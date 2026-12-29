// =========================================================================
// 🧭 旅圖 TripNote — 主應用程式控制器（純 JSON 驅動、防 XSS、行動優先）
// =========================================================================

(function () {
    const S = window.TripState;
    const B = window.TripBackend;

    // 應用全域狀態
    let currentUser = null;
    let currentTripId = null;
    let currentTrip = null;
    let currentTripRole = 'owner'; // 'owner' | 'editor'
    let currentMembers = {};
    let publicImagesMap = null; // 公開唯讀模式時使用
    let isPublicView = false;
    let isEditMode = false;
    let activeTab = 'tab-itinerary';
    let activeDayIndex = 0;
    let activeTodoPerson = '';
    let unsubscribeTrip = null;
    let lockHeartbeat = null;
    let saveTimer = null;
    let checkboxSaveTimer = null;
    let lastSavedSignature = '';
    let undoStack = [];
    let redoStack = [];
    let sortableInstances = [];
    let allRatesToTWD = { TWD: 1, JPY: 0.21, KRW: 0.024, USD: 32.5, EUR: 35.0, THB: 0.92, HKD: 4.15, SGD: 24.0 };
    try {
        const cachedRates = JSON.parse(localStorage.getItem('tripnote_cached_rates') || 'null');
        if (cachedRates && typeof cachedRates === 'object') Object.assign(allRatesToTWD, cachedRates);
    } catch (e) {}
    let pendingUploadTarget = null;
    let privacyUnlockedForTrip = new Set();
    let isTripOfflineView = false;
    let idleDisconnectTimer = null;
    let hasPendingLocalSave = false;
    let pendingRemoteTrip = null;
    let currentChecks = {};
    let currentLockHolder = null;

    function isItemChecked(obj) {
        if (!obj) return false;
        if (obj.id && Object.prototype.hasOwnProperty.call(currentChecks, obj.id)) {
            return !!currentChecks[obj.id];
        }
        return !!obj.completed;
    }

    // 🎯 僅就地切換 .completed class，絕不重繪整個 DOM（完全不打斷打字、不收鍵盤）
    function applyChecksToDOM() {
        document.querySelectorAll('[data-check-id]').forEach((el) => {
            const id = el.dataset.checkId;
            if (!id) return;
            if (Object.prototype.hasOwnProperty.call(currentChecks, id)) {
                el.classList.toggle('completed', !!currentChecks[id]);
            }
        });
    }

    function isUserActivelyTyping() {
        const ae = document.activeElement;
        if (!ae) return false;
        const inTrip = $('trip-tabs-root') && $('trip-tabs-root').contains(ae);
        const inHero = $('trip-hero') && $('trip-hero').contains(ae);
        if (!inTrip && !inHero) return false;
        return !!(ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
    }

    function applyPendingRemoteIfAny() {
        if (!pendingRemoteTrip || isUserActivelyTyping()) return;
        const incoming = pendingRemoteTrip;
        pendingRemoteTrip = null;
        if (isEditMode && hasPendingLocalSave) return;
        lastSavedSignature = JSON.stringify(incoming);
        currentTrip = incoming;
        undoStack = [lastSavedSignature];
        redoStack = [];
        renderFullTrip();
        showToast('🔄 已同步旅伴的最新更新');
    }

    function openPromptModal({ title, label, placeholder = '', defaultValue = '', hint = '', confirmText = '確定', onConfirm }) {
        openModal(
            `
            <div class="modal-title">
                <span>${S.escHtml(title)}</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>
            <div class="form-group">
                ${label ? `<label class="form-label">${S.escHtml(label)}</label>` : ''}
                <input id="pm-input" class="form-input" placeholder="${S.escHtml(placeholder)}" value="${S.escHtml(defaultValue)}">
                ${hint ? `<div style="font-size:11px; color:var(--text-muted); margin-top:6px; font-weight:600;">${S.escHtml(hint)}</div>` : ''}
            </div>
            <div class="modal-btn-row">
                <button class="modal-btn" id="m-cancel">取消</button>
                <button class="modal-btn primary" id="pm-ok">${S.escHtml(confirmText)}</button>
            </div>`,
            true
        );
        const inp = $('pm-input');
        setTimeout(() => { inp.focus(); inp.select(); }, 40);
        const submit = () => {
            const val = inp.value;
            closeModal();
            if (onConfirm) onConfirm(val);
        };
        $('m-close').onclick = closeModal;
        $('m-cancel').onclick = closeModal;
        $('pm-ok').onclick = submit;
        inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); submit(); }
        });
    }

    function isInAppBrowser() {
        const ua = navigator.userAgent || '';
        return /Line\/|Instagram|FBAN|FBAV|FB_IAB|Barcelona|MicroMessenger/i.test(ua);
    }

    function setupConnectionLifecycle() {
        const syncOfflineUI = () => {
            const off = B.isOffline();
            const lb = $('lobby-offline-banner');
            const tb = $('trip-offline-banner');
            if (lb) lb.classList.toggle('hidden', !off);
            if (tb) tb.classList.toggle('hidden', !(off || isTripOfflineView));
            if (off && isEditMode) {
                disableEditUI();
                setSyncStatus('cloud_off', '已離線（唯讀）', true);
                showToast('📴 網路中斷，已切換為離線唯讀保護', true);
            }
        };
        window.addEventListener('offline', syncOfflineUI);
        window.addEventListener('online', () => {
            isTripOfflineView = false;
            B.setConnectionActive(true);
            syncOfflineUI();
            showToast('🌐 網路已恢復連線');
        });
        syncOfflineUI();

        // 省 Firebase Spark 100 同時連線額度：非編輯且退居背景超過 2 分鐘自動釋放長連線
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                clearTimeout(idleDisconnectTimer);
                idleDisconnectTimer = setTimeout(() => {
                    if (document.hidden && !isEditMode) {
                        B.setConnectionActive(false);
                    }
                }, 120000);
            } else {
                clearTimeout(idleDisconnectTimer);
                if (!B.isOffline()) B.setConnectionActive(true);
            }
        });
    }

    // =====================================================================
    // 🛠️ 共用 UI 工具
    // =====================================================================
    const $ = (id) => document.getElementById(id);

    function setSplash(percent, msg) {
        const bar = $('splash-progress');
        const txt = $('splash-msg');
        if (bar) bar.style.width = percent + '%';
        if (txt && msg) txt.textContent = msg;
    }

    function hideSplash() {
        const el = $('splash-screen');
        if (!el || el.dataset.hidden === '1') return;
        el.dataset.hidden = '1';
        el.style.opacity = '0';
        setTimeout(() => { el.style.display = 'none'; }, 350);
    }

    let toastTimer = null;
    function showToast(msg, isError = false) {
        const el = $('toast-msg');
        if (!el) return;
        el.textContent = msg;
        el.classList.toggle('error', isError);
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
    }

    function setSyncStatus(icon, text, isError = false) {
        const el = $('sync-status');
        if (!el) return;
        el.innerHTML = `<span class="material-icons-round" style="font-size:14px; color:${isError ? 'var(--danger-color)' : '#10b981'};">${S.escHtml(icon)}</span><span>${S.escHtml(text)}</span>`;
    }

    function initDarkMode() {
        try {
            const saved = localStorage.getItem('tripnote_dark_mode');
            if (saved === 'true' || (saved !== 'false' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
                document.body.classList.add('dark-mode');
            }
        } catch (e) {}
    }

    function toggleDarkMode() {
        const dark = document.body.classList.toggle('dark-mode');
        try { localStorage.setItem('tripnote_dark_mode', String(dark)); } catch (e) {}
        showToast(dark ? '🌙 已切換為深色模式' : '☀️ 已切換為淺色模式');
    }

    function showSection(name) {
        $('view-auth').classList.toggle('hidden', name !== 'auth');
        $('view-lobby').classList.toggle('hidden', name !== 'lobby');
        $('view-trip').classList.toggle('hidden', name !== 'trip');
        document.body.classList.toggle('in-trip', name === 'trip');
        document.body.classList.toggle('public-view-mode', name === 'trip' && isPublicView);
    }

    function closeModal() {
        $('modal-root').innerHTML = '';
    }

    function openModal(innerHtml, center = false) {
        const root = $('modal-root');
        root.innerHTML = `<div class="modal-overlay ${center ? 'center' : ''}" id="active-modal-overlay"><div class="modal-sheet">${innerHtml}</div></div>`;
        const ov = $('active-modal-overlay');
        ov.addEventListener('click', (e) => {
            if (e.target === ov) closeModal();
        });
    }

    // 貼上純文字保護
    document.addEventListener('paste', (e) => {
        if (e.target && e.target.isContentEditable) {
            e.preventDefault();
            const text = (e.clipboardData || window.clipboardData).getData('text/plain');
            document.execCommand('insertText', false, text);
        }
    });

    // 短欄位按 Enter 結束編輯；備註欄位允許換行
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target && e.target.isContentEditable) {
            if (e.target.classList.contains('item-note') || e.target.classList.contains('sub-item-note')) {
                e.preventDefault();
                document.execCommand('insertText', false, '\n');
                return;
            }
            e.preventDefault();
            e.target.blur();
        }
    });

    // 匯率抓取
    function fetchExchangeRates() {
        fetch('https://api.exchangerate-api.com/v4/latest/TWD')
            .then((r) => r.json())
            .then((data) => {
                if (data && data.rates) {
                    Object.keys(data.rates).forEach((c) => {
                        if (data.rates[c] > 0) allRatesToTWD[c] = 1 / data.rates[c];
                    });
                    allRatesToTWD.TWD = 1;
                    try { localStorage.setItem('tripnote_cached_rates', JSON.stringify(allRatesToTWD)); } catch (e) {}
                    updateExchangeRateDisplay();
                    if (currentTrip && activeTab === 'tab-budget') renderBudgetSummary();
                }
            })
            .catch(() => updateExchangeRateDisplay());
    }

    function updateExchangeRateDisplay() {
        if (!currentTrip) return;
        const curr = currentTrip.meta.currency || 'JPY';
        const lbl = $('curr-label');
        const num = $('rate-num');
        if (lbl) lbl.textContent = curr;
        if (num) {
            const rate = allRatesToTWD[curr];
            num.textContent = rate ? rate.toFixed(4) : '—';
        }
    }

    let desktopItineraryMode = 'kanban';
    try {
        desktopItineraryMode = localStorage.getItem('tripnote_desktop_mode') || 'kanban';
    } catch (e) {}

    function applyDesktopItineraryMode(mode) {
        desktopItineraryMode = mode === 'single' ? 'single' : 'kanban';
        try { localStorage.setItem('tripnote_desktop_mode', desktopItineraryMode); } catch (e) {}
        document.body.classList.toggle('desktop-kanban-active', desktopItineraryMode === 'kanban');
        const singleBtn = $('btn-mode-single');
        const kanbanBtn = $('btn-mode-kanban');
        const hintEl = $('desktop-mode-hint-text');
        if (singleBtn) singleBtn.classList.toggle('active', desktopItineraryMode === 'single');
        if (kanbanBtn) kanbanBtn.classList.toggle('active', desktopItineraryMode === 'kanban');
        if (hintEl) {
            hintEl.textContent =
                desktopItineraryMode === 'kanban'
                    ? '多日看板模式：解鎖編輯後可直接用滑鼠將行程卡片跨天拖曳'
                    : '單日精編模式：寬版聚焦單一天行程細節，可用上方日期列快速切換';
        }
    }

    function setupDesktopShortcuts() {
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && $('modal-root') && $('modal-root').innerHTML) {
                closeModal();
                return;
            }
            const mod = e.metaKey || e.ctrlKey;
            if (!mod || !currentTrip || isPublicView) return;
            const k = e.key.toLowerCase();
            if (k === 's') {
                e.preventDefault();
                if (isEditMode) persistNow(true);
                else showToast('目前為唯讀模式（點鎖頭即可解鎖編輯）');
                return;
            }
            if (k === 'k') {
                e.preventDefault();
                openSearchModal();
                return;
            }
            const active = document.activeElement;
            const typing = active && (active.isContentEditable || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
            if (typing || !isEditMode) return;
            if (k === 'z' && !e.shiftKey) {
                e.preventDefault();
                undoAction();
            } else if ((k === 'z' && e.shiftKey) || k === 'y') {
                e.preventDefault();
                redoAction();
            }
        });
    }

    // =====================================================================
    // 🚀 啟動流程與 URL 參數處理 (?view= / ?invite=)
    // =====================================================================
    async function boot() {
        initDarkMode();
        applyDesktopItineraryMode(desktopItineraryMode);
        bindGlobalButtons();
        setupConnectionLifecycle();
        setupDesktopShortcuts();
        fetchExchangeRates();
        setSplash(35, '檢查網址與登入狀態...');

        const params = new URLSearchParams(window.location.search);
        const viewToken = params.get('view');
        const inviteToken = params.get('invite');

        if (inviteToken) {
            try { sessionStorage.setItem('tripnote_pending_invite', inviteToken); } catch (e) {}
        }

        // 先初始化後端
        B.init(async (user) => {
            currentUser = user;

            // 若是公開唯讀分享連結（免登入即可觀看）
            if (viewToken) {
                await openPublicShareView(viewToken);
                return;
            }

            if (!user) {
                cleanupTripListeners();
                isPublicView = false;
                renderAuthView();
                showSection('auth');
                setSplash(100, '請登入開始規劃');
                hideSplash();
                return;
            }

            // 檢查是否有待加入的協作邀請
            let pendingInvite = null;
            try { pendingInvite = sessionStorage.getItem('tripnote_pending_invite'); } catch (e) {}
            if (pendingInvite) {
                try { sessionStorage.removeItem('tripnote_pending_invite'); } catch (e) {}
                cleanUrlParams();
                try {
                    setSplash(75, '正在加入協作行程...');
                    const joinedId = await B.acceptInvite(pendingInvite, user);
                    showToast('🎉 已成功加入協作行程！');
                    await openTrip(joinedId, 'editor');
                    hideSplash();
                    return;
                } catch (err) {
                    showToast(err.message || '加入協作失敗', true);
                }
            }

            await openLobby();
            setSplash(100, '準備就緒');
            hideSplash();
        });
    }

    function cleanUrlParams() {
        try {
            const url = window.location.origin + window.location.pathname;
            window.history.replaceState({}, '', url);
        } catch (e) {}
    }

    function renderAuthView() {
        const configured = B.isFirebaseConfigured();
        const inApp = isInAppBrowser();
        let hasPendingInvite = false;
        try { hasPendingInvite = !!sessionStorage.getItem('tripnote_pending_invite'); } catch (e) {}
        const note = $('auth-setup-note');
        const invBanner = $('auth-invite-banner');
        const inAppWarn = $('inapp-browser-warning');
        const gBtn = $('btn-google-login');
        if (note) note.classList.toggle('hidden', configured);
        if (invBanner) invBanner.classList.toggle('hidden', !hasPendingInvite);
        if (inAppWarn) inAppWarn.classList.toggle('hidden', !inApp);
        if (gBtn) {
            gBtn.disabled = false;
            gBtn.style.opacity = configured && !inApp ? '1' : '0.7';
        }
    }

    async function openPublicShareView(token) {
        try {
            setSplash(65, '載入分享行程中...');
            const res = await B.loadPublicShare(token);
            isPublicView = true;
            isEditMode = false;
            currentChecks = {};
            currentTripId = res.tripData.meta.id;
            currentTrip = res.tripData;
            publicImagesMap = res.images || {};
            activeDayIndex = 0;
            activeTab = 'tab-itinerary';

            document.body.classList.add('view-mode-active');
            $('public-share-banner').classList.remove('hidden');
            showSection('trip');
            renderFullTrip();
            setSplash(100, '載入完成');
            hideSplash();
        } catch (err) {
            hideSplash();
            showToast(err.message || '無法讀取分享連結', true);
            isPublicView = false;
            renderAuthView();
            showSection('auth');
        }
    }

    // =====================================================================
    // 🗂️ 我的行程大廳
    // =====================================================================
    async function openLobby() {
        cleanupTripListeners();
        isPublicView = false;
        isEditMode = false;
        publicImagesMap = null;
        currentTripId = null;
        currentTrip = null;
        document.body.classList.remove('view-mode-active');
        $('public-share-banner').classList.add('hidden');

        // 渲染使用者資訊
        const av = $('lobby-user-avatar');
        if (currentUser.photoURL) {
            av.innerHTML = `<img src="${S.escHtml(currentUser.photoURL)}" alt="" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
        } else {
            av.textContent = (currentUser.displayName || '旅').slice(0, 1).toUpperCase();
        }
        $('lobby-user-name').textContent = currentUser.displayName || '旅人';
        $('lobby-user-email').textContent = currentUser.email || '';
        $('lobby-demo-banner').classList.toggle('hidden', B.getMode() !== 'demo');
        const lbOff = $('lobby-offline-banner');
        if (lbOff) lbOff.classList.toggle('hidden', !B.isOffline());

        showSection('lobby');
        await refreshLobbyList();
    }

    async function refreshLobbyList() {
        const listEl = $('lobby-trip-list');
        listEl.innerHTML = `<div class="empty-state"><p>讀取行程列表中...</p></div>`;
        try {
            const trips = await B.listUserTrips(currentUser.uid);
            $('lobby-trip-count').textContent = `${trips.length} / ${B.MAX_TRIPS} 個行程`;

            if (trips.length === 0) {
                listEl.innerHTML = `
                    <div class="empty-state">
                        <span class="material-icons-round">luggage</span>
                        <p>還沒有任何旅遊行程，點上方按鈕開始規劃吧！</p>
                        <button class="secondary-pill-btn" id="btn-empty-sample">✨ 建立「東京五天四夜」範例行程</button>
                    </div>`;
                const btn = $('btn-empty-sample');
                if (btn) btn.onclick = handleCreateSampleTrip;
                return;
            }

            listEl.innerHTML = trips
                .map((t) => {
                    const bgStyle = t.coverUrl
                        ? `background-image:url('${S.escHtml(t.coverUrl)}');`
                        : 'background:linear-gradient(135deg,#3f3f46,#18181b);';
                    const roleBadge =
                        t.role === 'editor'
                            ? `<span class="trip-badge collab">🤝 協作旅伴</span>`
                            : `<span class="trip-badge">👤 擁有者</span>`;
                    const updatedStr = t.updatedAt
                        ? new Date(t.updatedAt).toLocaleDateString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                        : '';
                    return `
                        <div class="trip-card" data-trip-id="${S.escHtml(t.id)}" data-role="${S.escHtml(t.role || 'owner')}">
                            <div class="trip-card-cover" style="${bgStyle}">
                                <div class="trip-card-badges">
                                    ${roleBadge}
                                    <span class="trip-badge">${S.escHtml(t.currency || 'JPY')} · ${t.dayCount || 1} 天</span>
                                </div>
                                <div>
                                    <div class="trip-card-title">${S.escHtml(t.title || '未命名行程')}</div>
                                    <div class="trip-card-sub">${S.escHtml(t.subtitle || '')}</div>
                                </div>
                            </div>
                            <div class="trip-card-footer">
                                <span>最後更新：${S.escHtml(updatedStr || '剛剛')}</span>
                                <div class="trip-card-ops">
                                    <button class="icon-chip-btn btn-dup-trip" data-id="${S.escHtml(t.id)}" title="複製行程"><span class="material-icons-round" style="font-size:16px;">content_copy</span></button>
                                    <button class="icon-chip-btn danger btn-del-trip" data-id="${S.escHtml(t.id)}" data-role="${S.escHtml(t.role || 'owner')}" data-title="${S.escHtml(t.title || '')}" title="${t.role === 'editor' ? '退出協作' : '刪除行程'}"><span class="material-icons-round" style="font-size:16px;">${t.role === 'editor' ? 'exit_to_app' : 'delete'}</span></button>
                                </div>
                            </div>
                        </div>`;
                })
                .join('');

            listEl.querySelectorAll('.trip-card').forEach((card) => {
                card.addEventListener('click', (e) => {
                    if (e.target.closest('.trip-card-ops')) return;
                    openTrip(card.dataset.tripId, card.dataset.role || 'owner');
                });
            });
            listEl.querySelectorAll('.btn-dup-trip').forEach((btn) => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    try {
                        showToast('正在複製行程...');
                        await B.duplicateTrip(currentUser, btn.dataset.id);
                        showToast('✅ 已建立行程副本');
                        await refreshLobbyList();
                    } catch (err) {
                        showToast(err.message || '複製失敗', true);
                    }
                });
            });
            listEl.querySelectorAll('.btn-del-trip').forEach((btn) => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const isEditor = btn.dataset.role === 'editor';
                    const msg = isEditor
                        ? `確定要退出協作行程「${btn.dataset.title}」嗎？`
                        : `確定要永久刪除「${btn.dataset.title}」與其照片嗎？此動作無法復原。`;
                    if (!confirm(msg)) return;
                    try {
                        await B.deleteOrLeaveTrip(currentUser, btn.dataset.id, btn.dataset.role);
                        showToast(isEditor ? '已退出協作行程' : '已刪除行程');
                        await refreshLobbyList();
                    } catch (err) {
                        showToast(err.message || '操作失敗', true);
                    }
                });
            });
        } catch (err) {
            listEl.innerHTML = `<div class="empty-state"><p>載入失敗：${S.escHtml(err.message)}</p></div>`;
        }
    }

    function openCreateTripModal() {
        let selectedCover = S.COVER_PRESETS[0].url;
        const coverHtml = S.COVER_PRESETS.map(
            (c, i) => `
            <div class="cover-opt ${i === 0 ? 'selected' : ''}" data-url="${S.escHtml(c.url)}" style="${c.url ? `background-image:url('${S.escHtml(c.url)}')` : 'background:linear-gradient(135deg,#3f3f46,#18181b)'}">
                <span>${S.escHtml(c.name)}</span>
            </div>`
        ).join('');
        const currOpts = S.CURRENCY_PRESETS.map((c) => `<option value="${c}" ${c === 'JPY' ? 'selected' : ''}>${c}</option>`).join('');

        openModal(`
            <div class="modal-title">
                <span>✈️ 建立新旅遊行程</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>
            <div class="form-group">
                <label class="form-label">行程名稱</label>
                <input id="m-trip-title" class="form-input" placeholder="例如：2026 京阪五天四夜" value="我的新旅程">
            </div>
            <div class="form-group">
                <label class="form-label">副標題（日期 / 人數 / 城市）</label>
                <input id="m-trip-sub" class="form-input" placeholder="例如：10/01 - 10/05 | 2人同行 | 東京">
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:8px;">
                <div class="form-group">
                    <label class="form-label">出發日期</label>
                    <input id="m-trip-date" type="date" class="form-input" value="${S.localISODate(7)}">
                </div>
                <div class="form-group">
                    <label class="form-label">天數</label>
                    <input id="m-trip-days" type="number" min="1" max="30" class="form-input" value="5">
                </div>
                <div class="form-group">
                    <label class="form-label">主要外幣</label>
                    <select id="m-trip-curr" class="form-select">${currOpts}</select>
                </div>
            </div>
            <div class="form-group">
                <label class="form-label">選擇封面風格</label>
                <div class="cover-picker" id="m-cover-picker">${coverHtml}</div>
            </div>
            <div class="modal-btn-row">
                <button class="modal-btn" id="m-cancel">取消</button>
                <button class="modal-btn primary" id="m-submit">建立並進入</button>
            </div>
        `);

        $('m-close').onclick = closeModal;
        $('m-cancel').onclick = closeModal;
        $('m-cover-picker').querySelectorAll('.cover-opt').forEach((el) => {
            el.onclick = () => {
                $('m-cover-picker').querySelectorAll('.cover-opt').forEach((x) => x.classList.remove('selected'));
                el.classList.add('selected');
                selectedCover = el.dataset.url;
            };
        });
        $('m-submit').onclick = async () => {
            const title = $('m-trip-title').value.trim() || '我的新旅程';
            const startDate = $('m-trip-date').value;
            const dayCount = Math.max(1, Math.min(30, parseInt($('m-trip-days').value, 10) || 3));
            const currency = $('m-trip-curr').value || 'JPY';
            let subtitle = $('m-trip-sub').value.trim();
            if (!subtitle && startDate) {
                const endD = new Date(startDate + 'T00:00:00');
                endD.setDate(endD.getDate() + dayCount - 1);
                const endIso = `${endD.getFullYear()}-${String(endD.getMonth() + 1).padStart(2, '0')}-${String(endD.getDate()).padStart(2, '0')}`;
                subtitle = `${S.formatShortDate(startDate)} - ${S.formatShortDate(endIso)} | ${dayCount}天`;
            }
            const data = S.createDefaultTripData({
                title,
                subtitle,
                currency,
                coverUrl: selectedCover,
                startDate,
                dayCount,
                owner: currentUser,
                payers: [currentUser.displayName ? currentUser.displayName.split(' ')[0] : '本人', '旅伴']
            });
            try {
                $('m-submit').disabled = true;
                const tripId = await B.createTrip(currentUser, data);
                closeModal();
                await openTrip(tripId, 'owner');
                showToast('🎉 新行程已建立！點擊「唯讀」解鎖即可編輯');
            } catch (err) {
                $('m-submit').disabled = false;
                showToast(err.message || '建立失敗', true);
            }
        };
    }

    function openDeleteAccountModal() {
        openModal(
            `
            <div class="modal-title">
                <span style="color:var(--danger-color);">🗑️ 刪除帳號與所有資料</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>
            <div style="font-size:13px; line-height:1.6; color:var(--text-main); margin-bottom:12px;">
                這將會<b>永久刪除</b>您在此 APP 中擁有的所有行程、分享連結、協作邀請與帳號資料，且無法復原。<br>
                <span style="font-size:11.5px; color:var(--text-muted);">（您存於 Google Drive 的 <code>TabiKaro Photos</code> 資料夾照片可另行於 Google 雲端硬碟自行決定是否保留或刪除。）</span>
            </div>
            <div class="form-group">
                <label class="form-label">請輸入 <b>DELETE</b> 確認永久刪除</label>
                <input id="del-acc-confirm" class="form-input" placeholder="DELETE" autocomplete="off">
            </div>
            <div class="modal-btn-row">
                <button class="modal-btn" id="m-cancel">取消</button>
                <button class="modal-btn danger" id="m-del-go">確認永久刪除</button>
            </div>`,
            true
        );
        $('m-close').onclick = closeModal;
        $('m-cancel').onclick = closeModal;
        $('m-del-go').onclick = async () => {
            if ($('del-acc-confirm').value.trim().toUpperCase() !== 'DELETE') {
                showToast('請正確輸入 DELETE 以確認', true);
                return;
            }
            try {
                $('m-del-go').disabled = true;
                $('m-del-go').textContent = '刪除中...';
                await B.deleteAccountAndAllData(currentUser);
                closeModal();
                showToast('已徹底刪除帳號與所有雲端資料');
            } catch (err) {
                $('m-del-go').disabled = false;
                $('m-del-go').textContent = '確認永久刪除';
                showToast('刪除失敗：' + (err.message || err.code), true);
            }
        };
    }

    async function handleCreateSampleTrip() {
        try {
            const sample = S.createSampleDemoTrip(currentUser);
            const id = await B.createTrip(currentUser, sample);
            showToast('✨ 已建立東京範例行程');
            await openTrip(id, 'owner');
        } catch (err) {
            showToast(err.message || '建立範例失敗', true);
        }
    }

    // =====================================================================
    // 🗺️ 開啟單一行程工作區與即時同步
    // =====================================================================
    function cleanupTripListeners() {
        if (unsubscribeTrip) {
            unsubscribeTrip();
            unsubscribeTrip = null;
        }
        clearInterval(lockHeartbeat);
        clearTimeout(saveTimer);
        clearTimeout(checkboxSaveTimer);
        if (currentTripId && isEditMode && !isPublicView) {
            B.releaseLock(currentTripId);
        }
        destroySortables();
    }

    async function openTrip(tripId, role = 'owner') {
        cleanupTripListeners();
        currentTripId = tripId;
        currentTripRole = role;
        isPublicView = false;
        isEditMode = false;
        activeDayIndex = 0;
        activeTab = 'tab-itinerary';
        undoStack = [];
        redoStack = [];
        lastSavedSignature = '';
        currentChecks = {};
        currentLockHolder = null;
        hasPendingLocalSave = false;
        pendingRemoteTrip = null;

        document.body.classList.add('view-mode-active');
        $('public-share-banner').classList.add('hidden');
        updateEditToggleUI();
        setSyncStatus('sync', '載入中...');
        showSection('trip');

        let firstLoad = true;
        isTripOfflineView = B.isOffline();
        const tbOff = $('trip-offline-banner');
        if (tbOff) tbOff.classList.toggle('hidden', !isTripOfflineView);

        unsubscribeTrip = B.subscribeTrip(tripId, {
            onOfflineFallback: () => {
                isTripOfflineView = true;
                if (tbOff) tbOff.classList.remove('hidden');
                setSyncStatus('cloud_off', '離線快取');
            },
            onChecks: (checksMap) => {
                currentChecks = checksMap || {};
                applyChecksToDOM();
            },
            onData: (tripData) => {
                if (!B.isOffline()) {
                    isTripOfflineView = false;
                    if (tbOff) tbOff.classList.add('hidden');
                }
                const sig = JSON.stringify(tripData);
                if (sig === lastSavedSignature && !firstLoad) return;

                // 🛡️ 防吃字保護：若目前正在輸入框/行程格內打字，先暫存遠端更新，等離開輸入框再套用！
                if (!firstLoad && isUserActivelyTyping()) {
                    pendingRemoteTrip = tripData;
                    return;
                }

                lastSavedSignature = sig;
                currentTrip = tripData;
                // 🛡️ 收到遠端更新時重置復原堆疊，避免 Undo 誤刪旅伴剛加的內容！
                undoStack = [sig];
                redoStack = [];
                if (currentTrip.meta.ownerUid === currentUser.uid) {
                    currentTripRole = 'owner';
                }

                // 恢復這支手機記憶的待辦人員
                try {
                    const savedPerson = localStorage.getItem(`tripnote_todo_person_${tripId}`);
                    if (savedPerson && currentTrip.todo.people.some((p) => p.name === savedPerson)) {
                        activeTodoPerson = savedPerson;
                    }
                } catch (e) {}
                if (!activeTodoPerson || !currentTrip.todo.people.some((p) => p.name === activeTodoPerson)) {
                    activeTodoPerson = currentTrip.todo.people[0]?.name || '預設範本';
                }

                if (activeDayIndex >= currentTrip.days.length) activeDayIndex = 0;

                renderFullTrip();
                setSyncStatus(
                    isTripOfflineView ? 'cloud_off' : 'cloud_done',
                    isTripOfflineView ? '離線快取' : B.getMode() === 'firebase' ? '雲端已同步' : '本機已儲存'
                );
                if (!firstLoad) showToast('🔄 行程已自動同步最新變更');
                firstLoad = false;
            },
            onLock: (lock) => {
                currentLockHolder = lock || null;
                if (lock && lock.deviceId !== B.getDeviceId() && isEditMode) {
                    // 🛡️ 被強制接管：取消未送出的 debounce、保留未存草稿供下載、並自動回滾到雲端最新版消除幽靈項目！
                    const hadUnsaved = hasPendingLocalSave;
                    const unsavedDraft = hadUnsaved && currentTrip ? JSON.parse(JSON.stringify(currentTrip)) : null;
                    clearTimeout(saveTimer);
                    hasPendingLocalSave = false;
                    pendingRemoteTrip = null;
                    disableEditUI();
                    const takerName = lock.name || '其他裝置';
                    setSyncStatus('cloud_off', `權限已被「${takerName.split(' ')[0]}」接管`, true);

                    // 立刻向雲端重新拉取最新權威版本，徹底消除未存檔的幽靈項目！
                    B.fetchTripOnce(currentTripId)
                        .then((fresh) => {
                            if (fresh && fresh.tripData) {
                                currentTrip = fresh.tripData;
                                currentChecks = fresh.checks || currentChecks;
                                lastSavedSignature = JSON.stringify(currentTrip);
                                undoStack = [lastSavedSignature];
                                redoStack = [];
                                renderFullTrip();
                            }
                        })
                        .catch(() => {});

                    openTakeoverNoticeModal(takerName, unsavedDraft);
                    return;
                }
                updateEditToggleUI();
            },
            onMembers: (members) => {
                currentMembers = members || {};
                const count = Object.keys(currentMembers).length;
                const pill = $('trip-members-pill');
                if (pill) {
                    if (count > 1) {
                        pill.textContent = `👥 ${count} 人協作`;
                        pill.classList.remove('hidden');
                    } else {
                        pill.classList.add('hidden');
                    }
                }
            },
            onError: (err) => {
                showToast(err.message || '讀取行程失敗', true);
                openLobby();
            }
        });
    }

    // =====================================================================
    // 🔓 編輯鎖與存檔機制
    // =====================================================================
    function openTakeoverNoticeModal(takerName, unsavedDraft) {
        openModal(
            `
            <div class="modal-title">
                <span style="color:var(--warn-color);">⚠️ 編輯權限已被接管</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>
            <div style="font-size:13px; line-height:1.6; margin-bottom:12px;">
                <b>${S.escHtml(takerName)}</b> 已強制接管此行程的編輯權。<br>
                為避免畫面不同步，系統已將您的畫面自動還原為雲端最新版本並切回唯讀模式。
                ${unsavedDraft ? '<br><br>💡 偵測到您被接管前有尚未同步完成的編輯，可點擊下方按鈕下載草稿備份。' : ''}
            </div>
            <div class="modal-btn-row">
                ${unsavedDraft ? '<button class="modal-btn" id="m-dl-draft" style="background:#d97706; color:#fff;">📥 下載未存草稿</button>' : ''}
                <button class="modal-btn primary" id="m-ok">我知道了</button>
            </div>`,
            true
        );
        $('m-close').onclick = closeModal;
        $('m-ok').onclick = closeModal;
        const dlBtn = $('m-dl-draft');
        if (dlBtn && unsavedDraft) {
            dlBtn.onclick = () => {
                const blob = new Blob([JSON.stringify(unsavedDraft, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `未存檔草稿_${Date.now()}.json`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                showToast('📥 已下載未存檔草稿 JSON');
            };
        }
    }

    function updateEditToggleUI() {
        const btn = $('btn-toggle-edit');
        const icon = $('edit-toggle-icon');
        const lbl = $('edit-toggle-label');
        if (!btn) return;
        if (isEditMode) {
            btn.style.background = '#d97706';
            icon.textContent = 'lock_open';
            lbl.textContent = '編輯中';
        } else if (
            currentLockHolder &&
            currentLockHolder.deviceId !== B.getDeviceId() &&
            Date.now() - (currentLockHolder.timestamp || 0) < 180000
        ) {
            const shortName = String(currentLockHolder.name || '旅伴').split(' ')[0].slice(0, 8);
            btn.style.background = '#b45309';
            icon.textContent = 'lock';
            lbl.textContent = `${shortName}編輯中`;
        } else {
            btn.style.background = '#52525b';
            icon.textContent = 'lock';
            lbl.textContent = '唯讀';
        }
    }

    function enableEditUI() {
        isEditMode = true;
        document.body.classList.remove('view-mode-active');
        updateEditToggleUI();
        initSortables();
        // 🛡️ 每次全新解鎖都以最新雲端版本作為 Undo 起點，絕不回滾到別人的舊版本！
        undoStack = currentTrip ? [JSON.stringify(currentTrip)] : [];
        redoStack = [];
        hasPendingLocalSave = false;
        showToast('🔓 已解鎖編輯模式');
        setSyncStatus('edit', '編輯中');

        clearInterval(lockHeartbeat);
        lockHeartbeat = setInterval(() => {
            if (isEditMode && currentTripId) B.refreshLock(currentTripId);
        }, 60000);
    }

    function disableEditUI() {
        isEditMode = false;
        document.body.classList.add('view-mode-active');
        updateEditToggleUI();
        destroySortables();
        clearInterval(lockHeartbeat);
    }

    async function toggleEditMode() {
        if (isPublicView || !currentTrip) return;
        if (B.isOffline() || isTripOfflineView) {
            showToast('📴 目前處於離線模式，請恢復網路連線後再解鎖編輯', true);
            return;
        }

        if (!isEditMode) {
            setSyncStatus('sync', '申請編輯權限...');
            try {
                const res = await B.acquireLock(currentTripId, currentUser);
                if (res.acquired) {
                    enableEditUI();
                } else {
                    setSyncStatus('cloud_off', '有人正在編輯', true);
                    const holderName = (res.holder && res.holder.name) || '其他裝置';
                    if (confirm(`🚨 目前「${holderName}」正在編輯此行程！\n\n是否要【強制接管】編輯權？\n（對方的裝置將自動切回唯讀模式）`)) {
                        await B.forceTakeoverLock(currentTripId, currentUser);
                        showToast('⚔️ 已接管編輯權限');
                        enableEditUI();
                    }
                }
            } catch (err) {
                setSyncStatus('cloud_off', '連線失敗', true);
                showToast('無法連線至資料庫，請檢查網路', true);
            }
        } else {
            setSyncStatus('sync', '儲存並鎖定中...');
            const ok = await persistNow(true);
            if (!ok) {
                showToast('❌ 儲存失敗，維持編輯模式', true);
                return;
            }
            disableEditUI();
            await B.releaseLock(currentTripId);
            setSyncStatus('cloud_done', '已儲存並鎖定');
            showToast('🔒 已儲存並鎖定為唯讀模式');
        }
    }

    function pushUndoSnapshot() {
        if (!currentTrip) return;
        const snap = JSON.stringify(currentTrip);
        if (undoStack.length === 0 || undoStack[undoStack.length - 1] !== snap) {
            undoStack.push(snap);
            if (undoStack.length > 40) undoStack.shift();
            redoStack = [];
        }
    }

    function markDirty(skipHistory = false) {
        if (isPublicView || !currentTrip) return;
        if (!skipHistory) pushUndoSnapshot();
        updatePhotoQuotaUI();
        hasPendingLocalSave = true;

        setSyncStatus('sync', '等待同步...');
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => persistNow(false), 1200);
    }

    async function persistNow(isManual = false) {
        if (isPublicView || !currentTrip || !currentTripId) return false;
        clearTimeout(saveTimer);
        if (!isEditMode && !isManual) return false;

        try {
            if (B.getMode() === 'firebase') {
                const owns = await B.verifyLockOwnership(currentTripId);
                if (!owns) {
                    disableEditUI();
                    setSyncStatus('cloud_off', '編輯權限已失效', true);
                    return false;
                }
            }
            setSyncStatus('sync', '同步中...');
            lastSavedSignature = JSON.stringify(currentTrip);
            await B.saveTripData(currentTripId, currentTrip, currentUser);
            hasPendingLocalSave = false;
            setSyncStatus('cloud_done', B.getMode() === 'firebase' ? '雲端已同步' : '本機已儲存');
            if (isManual) showToast('✅ 已儲存');
            return true;
        } catch (err) {
            console.error('儲存失敗：', err);
            setSyncStatus('cloud_off', '儲存失敗', true);
            if (isManual) showToast('儲存失敗：' + err.message, true);
            return false;
        }
    }

    // 🎯 獨立節點核取更新：寫入 trips/{tripId}/checks/{itemId}，與行程編輯完全解耦！
    function syncDecoupledCheckbox(itemId, checkedVal) {
        if (isPublicView || !currentTrip || !currentTripId || !itemId) return;
        if (B.isOffline() || isTripOfflineView) {
            showToast('📴 離線中，核取狀態僅暫存於目前畫面');
            return;
        }
        B.setItemCheck(currentTripId, itemId, checkedVal)
            .then(() => {
                if (!isEditMode) setSyncStatus('cloud_done', '核取狀態已同步');
            })
            .catch(() => setSyncStatus('cloud_off', '核取同步失敗', true));
    }

    function undoAction() {
        if (!isEditMode || undoStack.length <= 1) {
            showToast('已經是最早的狀態囉！');
            return;
        }
        const current = undoStack.pop();
        redoStack.push(current);
        currentTrip = S.normalizeTripData(JSON.parse(undoStack[undoStack.length - 1]), currentTripId);
        renderFullTrip();
        markDirty(true);
        showToast('↩️ 已復原上一步');
    }

    function redoAction() {
        if (!isEditMode || redoStack.length === 0) {
            showToast('沒有可重做的動作囉！');
            return;
        }
        const next = redoStack.pop();
        undoStack.push(next);
        currentTrip = S.normalizeTripData(JSON.parse(next), currentTripId);
        renderFullTrip();
        markDirty(true);
        showToast('↪️ 已重做');
    }

    // =====================================================================
    // 🎨 完整渲染器（6 大分頁全部由 JSON 安全產生）
    // =====================================================================
    function renderFullTrip() {
        if (!currentTrip) return;
        renderHero();
        renderItineraryTab();
        renderTransportTab();
        renderHotelTab();
        renderShoppingTab();
        renderBudgetTab();
        renderTodoTab();
        updatePhotoQuotaUI();
        switchTabUI(activeTab);
        if (isEditMode) initSortables();
        hydrateVisibleThumbnails();
    }

    function updatePhotoQuotaUI() {
        if (!currentTrip) return;
        const count = S.collectAllImageIds(currentTrip).length;
        const el = $('photo-quota-text');
        if (el) {
            el.textContent = B.getMode() === 'firebase' ? `Drive (${count}張)` : `本機 (${count}張)`;
        }
    }

    function renderHero() {
        const hero = $('trip-hero');
        const cover = currentTrip.meta.coverUrl;
        if (cover) {
            hero.style.background = `linear-gradient(to bottom, rgba(39,39,42,0.3), rgba(24,24,27,0.86)), url('${cover.replace(/'/g, '%27')}') center/cover`;
        } else {
            hero.style.background = 'linear-gradient(135deg, #3f3f46 0%, #18181b 100%)';
        }
        $('hero-title').textContent = currentTrip.meta.title || '我的旅遊行程';
        $('hero-subtitle').textContent = currentTrip.meta.subtitle || '';
        updateExchangeRateDisplay();
    }

    // 共用：連結按鈕群與照片相簿按鈕 HTML
    function buildLinksAndPhotoHtml(entity, entityType, pathInfo, small = false) {
        const iconSize = small ? 12 : 14;
        const linksHtml = (entity.links || [])
            .map(
                (url, li) => `
                <div class="action-box has-link" data-action="open-link" data-url="${S.escHtml(url)}" title="${S.escHtml(url)}">
                    <span class="material-icons-round" style="font-size:${iconSize}px; pointer-events:none;">link</span>
                    <div class="img-delete-badge" data-action="del-link" data-path="${S.escHtml(pathInfo)}" data-link-idx="${li}">×</div>
                </div>`
            )
            .join('');

        const addLinkHtml = `<div class="action-box link-box" data-action="add-link" data-path="${S.escHtml(pathInfo)}" title="新增連結"><span class="material-icons-round" style="font-size:${iconSize}px; color:var(--text-muted);">link</span></div>`;

        const imgIds = entity.imageIds || [];
        let photoHtml = '';
        if (imgIds.length > 0) {
            const firstId = imgIds[0];
            const badge = imgIds.length > 1 ? `<div class="album-count-badge">+${imgIds.length - 1}</div>` : '';
            photoHtml = `
                <div class="action-box has-photo photo-box" data-action="open-album" data-path="${S.escHtml(pathInfo)}">
                    <div class="photo-thumb-wrap">
                        <img class="lazy-trip-img" data-img-id="${S.escHtml(firstId)}" alt="照片">
                        ${badge}
                    </div>
                    <div class="img-add-badge" data-action="upload-img" data-path="${S.escHtml(pathInfo)}" title="新增照片">+</div>
                </div>`;
        } else {
            photoHtml = `<div class="action-box photo-box" data-action="upload-img" data-path="${S.escHtml(pathInfo)}" title="上傳照片"><span class="material-icons-round" style="font-size:${iconSize}px; color:var(--text-muted);">image</span></div>`;
        }

        return linksHtml + addLinkHtml + photoHtml;
    }

    function buildCloseTimeHtml(closeStart, closeEnd, pathInfo) {
        const filled = !!(closeStart || closeEnd);
        return `
            <div class="close-time-wrap ${filled ? 'has-close-time' : 'close-time-empty'}">
                <span class="material-icons-round">schedule</span>
                <span class="close-time-slot">
                    <span class="close-time-text">${S.escHtml(closeStart || '--:--')}</span>
                    <input type="time" class="close-time-input" data-field="closeStart" data-path="${S.escHtml(pathInfo)}" value="${S.escHtml(closeStart || '')}">
                </span>
                <span class="close-time-sep">–</span>
                <span class="close-time-slot">
                    <span class="close-time-text">${S.escHtml(closeEnd || '--:--')}</span>
                    <input type="time" class="close-time-input" data-field="closeEnd" data-path="${S.escHtml(pathInfo)}" value="${S.escHtml(closeEnd || '')}">
                </span>
                <span class="material-icons-round close-time-clear" data-action="clear-close-time" data-path="${S.escHtml(pathInfo)}" title="清除營業時間">close</span>
            </div>`;
    }

    // ---------------------------------------------------------------------
    // 1. 行程分頁
    // ---------------------------------------------------------------------
    function renderItineraryTab() {
        const tabsEl = $('day-tabs-container');
        const daysEl = $('itinerary-days-container');
        const days = currentTrip.days || [];
        if (activeDayIndex >= days.length) activeDayIndex = Math.max(0, days.length - 1);

        tabsEl.innerHTML = days
            .map((d, idx) => {
                const m = (d.title || '').match(/\d{1,2}\/\d{1,2}/);
                const dateStr = m ? m[0] : '日期';
                return `
                    <div class="day-tab ${idx === activeDayIndex ? 'active' : ''}" data-day-idx="${idx}">
                        <div class="day-num">${idx + 1}</div>
                        <div class="day-date">${S.escHtml(dateStr)}</div>
                    </div>`;
            })
            .join('');

        daysEl.innerHTML = days
            .map((day, dIdx) => {
                const schedule = S.computeDaySchedule(day.items || []);
                const itemsHtml = (day.items || [])
                    .map((it, iIdx) => {
                        const sch = schedule[iIdx];
                        const path = `day:${dIdx}:item:${iIdx}`;
                        const isLast = iIdx === day.items.length - 1;
                        const noteEmpty = !it.note || !it.note.trim();

                        const subsHtml = (it.subs || [])
                            .map((sub, sIdx) => {
                                const subPath = `day:${dIdx}:item:${iIdx}:sub:${sIdx}`;
                                const subNoteEmpty = !sub.note || !sub.note.trim();
                                return `
                                    <div class="sub-item ${isItemChecked(sub) ? 'completed' : ''}" data-sub-idx="${sIdx}" data-check-id="${S.escHtml(sub.id)}">
                                        <div class="sub-drag-handle">⋮⋮</div>
                                        <div class="checkbox-wrapper" data-action="toggle-check" data-path="${subPath}">
                                            <div class="custom-checkbox"></div>
                                        </div>
                                        <div style="flex-grow:1; min-width:0; display:flex; flex-direction:column;">
                                            <div style="display:flex; align-items:center; gap:4px;">
                                                <span class="material-icons-round" style="font-size:12px; color:var(--text-muted);">subdirectory_arrow_right</span>
                                                <span class="editable sub-item-title" contenteditable="true" data-path="${subPath}" data-field="title">${S.escHtml(sub.title)}</span>
                                                <span class="material-icons-round" style="font-size:13px; color:var(--accent-color); cursor:pointer;" data-action="nav-sub" data-path="${subPath}" title="Google 地圖搜尋">place</span>
                                            </div>
                                            <div class="editable sub-item-note ${subNoteEmpty ? 'note-empty' : ''}" contenteditable="true" data-placeholder="備註..." data-path="${subPath}" data-field="note">${S.escHtml(sub.note)}</div>
                                            ${buildCloseTimeHtml(sub.closeStart, sub.closeEnd, subPath)}
                                        </div>
                                        <div class="right-action-group">
                                            ${buildLinksAndPhotoHtml(sub, 'sub', subPath, true)}
                                            <div class="action-box move-box" data-action="move-sub" data-path="${subPath}" title="移動子地點到別天"><span class="material-icons-round" style="font-size:12px; color:var(--text-muted);">event_repeat</span></div>
                                            <div class="action-box delete-box" data-action="del-sub" data-path="${subPath}" title="刪除子地點"><span class="material-icons-round" style="font-size:12px; color:var(--danger-color);">close</span></div>
                                        </div>
                                    </div>`;
                            })
                            .join('');

                        const hasSubs = (it.subs || []).length > 0;
                        return `
                            <div class="timeline-item ${isItemChecked(it) ? 'completed' : ''}" data-item-idx="${iIdx}" data-check-id="${S.escHtml(it.id)}">
                                <div class="drag-handle">⋮⋮</div>
                                <div class="checkbox-wrapper" data-action="toggle-check" data-path="${path}">
                                    <div class="custom-checkbox"></div>
                                </div>
                                <div class="time-column">
                                    <div class="start-time-wrap">
                                        <div class="start-time editable" contenteditable="true" data-path="${path}" data-field="startTime">${S.escHtml(sch.startTime)}</div>
                                        <input type="time" step="300" class="start-time-input" data-path="${path}" data-field="startTimePicker" value="${S.escHtml(sch.startTime)}">
                                    </div>
                                    <div class="duration-wrap">停留 <span class="duration editable" contenteditable="true" data-path="${path}" data-field="durationMins">${S.escHtml(S.formatMins(it.durationMins))}</span></div>
                                    <div class="end-time">${S.escHtml(sch.endTime)}</div>
                                    ${buildCloseTimeHtml(it.closeStart, it.closeEnd, path)}
                                    <div class="auto-start">預計 ${S.escHtml(sch.expectedTime)}</div>
                                    ${
                                        !isLast
                                            ? `<div class="gap-text ${sch.isOverlap ? 'gap-negative' : ''}" title="${sch.isOverlap ? '與下一個行程時間重疊' : ''}">隔 <span class="gap-mins editable" contenteditable="true" data-path="${path}" data-field="gapMins">${S.escHtml(S.formatSignedMins(it.gapMins))}</span></div>`
                                            : ''
                                    }
                                </div>
                                <div class="content-box">
                                    <div class="item-title">
                                        <span class="editable item-name-target" contenteditable="true" data-path="${path}" data-field="title">${S.escHtml(it.title)}</span>
                                    </div>
                                    <div class="item-note editable ${noteEmpty ? 'note-empty' : ''}" contenteditable="true" data-placeholder="輸入備註..." data-path="${path}" data-field="note">${S.escHtml(it.note)}</div>
                                    <div class="action-row">
                                        <button class="btn-nav btn-circle" data-action="nav-item" data-path="${path}" title="Google 地圖導航"><span class="material-icons-round" style="font-size:15px;">place</span></button>
                                        <a class="pdf-nav-link" href="${S.escHtml(buildItemGoogleMapsUrl(dIdx, iIdx))}" target="_blank" rel="noopener noreferrer">📍 地圖導航</a>
                                        <button class="btn-nav btn-circle add-sub-btn" data-action="add-sub" data-path="${path}" title="新增子地點"><span class="material-icons-round" style="font-size:15px;">add</span></button>
                                        ${
                                            hasSubs
                                                ? `<button class="btn-nav btn-circle sub-toggle-btn" data-action="toggle-subs" data-path="${path}" title="收合/展開子地點"><span class="material-icons-round" style="font-size:15px;">${it.subsCollapsed ? 'expand_more' : 'expand_less'}</span></button>`
                                                : ''
                                        }
                                        <div class="travel-time-wrap">
                                            <span class="material-icons-round transport-icon" data-action="cycle-transport" data-path="${path}" title="點擊切換交通工具">${S.escHtml(it.transportMode || 'directions_transit')}</span>
                                            <span class="editable travel-time" contenteditable="true" data-path="${path}" data-field="travelMins" style="min-width:18px; text-align:center;">${S.escHtml(S.formatMins(it.travelMins))}</span>
                                        </div>
                                    </div>
                                </div>
                                <div class="right-action-group">
                                    ${buildLinksAndPhotoHtml(it, 'item', path, false)}
                                    <div class="action-box move-box" data-action="move-item" data-path="${path}" title="移動到別天"><span class="material-icons-round" style="font-size:14px; color:var(--text-muted);">event_repeat</span></div>
                                    <div class="action-box delete-box" data-action="del-item" data-path="${path}" title="刪除行程"><span class="material-icons-round" style="font-size:14px; color:var(--danger-color);">delete</span></div>
                                </div>
                                ${
                                    hasSubs
                                        ? `<div class="sub-items-container ${it.subsCollapsed ? 'collapsed' : ''}" data-day-idx="${dIdx}" data-item-idx="${iIdx}">${subsHtml}</div>`
                                        : ''
                                }
                            </div>`;
                    })
                    .join('');

                return `
                    <div class="glass-card day-card ${dIdx === activeDayIndex ? 'day-card-active' : ''}" data-day-idx="${dIdx}">
                        <div class="flex-between" style="margin-bottom:8px;">
                            <h2 class="section-title editable" contenteditable="true" data-path="day:${dIdx}" data-field="title" style="margin-bottom:0;">${S.escHtml(day.title)}</h2>
                            <div class="edit-only" style="display:flex; gap:5px; align-items:center; flex-shrink:0;">
                                <div class="action-box" data-action="move-day" data-day-idx="${dIdx}" data-dir="-1" title="往前一天"><span class="material-icons-round" style="font-size:16px;">chevron_left</span></div>
                                <div class="action-box" data-action="move-day" data-day-idx="${dIdx}" data-dir="1" title="往後一天"><span class="material-icons-round" style="font-size:16px;">chevron_right</span></div>
                                <div class="action-box delete-box" data-action="del-day" data-day-idx="${dIdx}" title="刪除此天"><span class="material-icons-round" style="font-size:16px; color:var(--danger-color);">delete_outline</span></div>
                            </div>
                        </div>
                        <div class="day-items-list" data-day-idx="${dIdx}">${itemsHtml || '<div style="text-align:center; padding:18px 0; font-size:12px; color:var(--text-muted); font-weight:700;">這天還沒有安排行程，解鎖編輯後點擊下方新增</div>'}</div>
                        <button class="add-btn edit-only" data-action="add-item" data-day-idx="${dIdx}">
                            <span class="material-icons-round" style="font-size:18px;">add_circle</span> 新增行程
                        </button>
                    </div>`;
            })
            .join('');

        // 綁定 Day Tabs 切換
        tabsEl.querySelectorAll('.day-tab').forEach((tab) => {
            tab.onclick = () => {
                activeDayIndex = parseInt(tab.dataset.dayIdx, 10);
                renderItineraryTab();
                if (isEditMode) initSortables();
                hydrateVisibleThumbnails();
                const activeTabEl = tabsEl.querySelector(`.day-tab[data-day-idx="${activeDayIndex}"]`);
                if (activeTabEl) activeTabEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
            };
        });
    }

    // ---------------------------------------------------------------------
    // 2. 交通分頁（自動依日期排序與分組）
    // ---------------------------------------------------------------------
    function renderTransportTab() {
        const container = $('transport-list');
        const list = currentTrip.transport || [];
        if (list.length === 0) {
            container.innerHTML = `<div style="text-align:center; padding:18px 0; font-size:12px; color:var(--text-muted); font-weight:700;">尚無交通指南，解鎖後可新增並依日期自動分組</div>`;
            return;
        }
        const indexed = list.map((item, idx) => ({ item, idx }));
        indexed.sort((a, b) => (a.item.date || '9999-12-31').localeCompare(b.item.date || '9999-12-31'));

        let html = '';
        let lastDate = null;
        indexed.forEach(({ item, idx }) => {
            const d = item.date || '';
            if (d !== lastDate) {
                lastDate = d;
                const label = d ? `${S.formatShortDate(d)} 交通安排與指南` : '未設定日期';
                html += `<div class="transport-date-header"><span class="material-icons-round" style="font-size:16px;">calendar_month</span>${S.escHtml(label)}</div>`;
            }
            const path = `transport:${idx}`;
            const noteEmpty = !item.note || !item.note.trim();
            html += `
                <div class="timeline-item ${isItemChecked(item) ? 'completed' : ''}" data-idx="${idx}" data-check-id="${S.escHtml(item.id)}">
                    <div class="drag-handle">⋮⋮</div>
                    <div class="checkbox-wrapper" data-action="toggle-check" data-path="${path}"><div class="custom-checkbox"></div></div>
                    <div class="transport-date-col">
                        <div class="transport-date-display">${S.escHtml(S.formatShortDate(item.date))}</div>
                        <input type="date" class="transport-date-input" data-path="${path}" data-field="date" value="${S.escHtml(item.date || '')}">
                    </div>
                    <div class="content-box">
                        <div class="item-title"><span class="editable" contenteditable="true" data-path="${path}" data-field="title">${S.escHtml(item.title)}</span></div>
                        <div class="item-note editable ${noteEmpty ? 'note-empty' : ''}" contenteditable="true" data-placeholder="班次或票券備註..." data-path="${path}" data-field="note">${S.escHtml(item.note)}</div>
                    </div>
                    <div class="right-action-group">
                        ${buildLinksAndPhotoHtml(item, 'transport', path, false)}
                        <div class="action-box delete-box" data-action="del-transport" data-path="${path}"><span class="material-icons-round" style="font-size:14px; color:var(--danger-color);">delete</span></div>
                    </div>
                </div>`;
        });
        container.innerHTML = html;
    }

    // ---------------------------------------------------------------------
    // 3. 住宿分頁
    // ---------------------------------------------------------------------
    function renderHotelTab() {
        const container = $('hotel-list');
        const list = currentTrip.hotels || [];
        if (list.length === 0) {
            container.innerHTML = `<div class="glass-card" style="text-align:center; padding:20px; font-size:12px; color:var(--text-muted); font-weight:700;">尚無住宿資料</div>`;
            return;
        }
        container.innerHTML = list
            .map((h, idx) => {
                const path = `hotel:${idx}`;
                return `
                    <div class="glass-card hotel-card">
                        <div class="flex-between" style="margin-bottom:10px; align-items:flex-start;">
                            <h2 class="section-title editable" contenteditable="true" data-path="${path}" data-field="header" style="margin-bottom:0;">
                                <span class="material-icons-round" style="font-size:18px;">bed</span> ${S.escHtml(h.header)}
                            </h2>
                            <div class="right-action-group">
                                ${buildLinksAndPhotoHtml(h, 'hotel', path, false)}
                                <div class="action-box delete-box" data-action="del-hotel" data-path="${path}"><span class="material-icons-round" style="font-size:14px; color:var(--danger-color);">delete</span></div>
                            </div>
                        </div>
                        <div class="editable" contenteditable="true" data-path="${path}" data-field="name" style="font-weight:800; font-size:15px; margin-bottom:6px;">${S.escHtml(h.name)}</div>
                        <div class="item-note editable" contenteditable="true" data-placeholder="入住/退房/訂房編號..." data-path="${path}" data-field="note">${S.escHtml(h.note)}</div>
                        <button class="btn-nav" data-action="nav-hotel" data-path="${path}" style="margin-top:8px;">
                            <span class="material-icons-round" style="font-size:13px;">place</span> 導航至飯店
                        </button>
                    </div>`;
            })
            .join('');
    }

    // ---------------------------------------------------------------------
    // 4. 採買分頁
    // ---------------------------------------------------------------------
    function renderShoppingTab() {
        const container = $('shopping-list');
        const list = currentTrip.shopping || [];
        if (list.length === 0) {
            container.innerHTML = `<div style="text-align:center; padding:18px 0; font-size:12px; color:var(--text-muted); font-weight:700;">尚無採買項目</div>`;
            return;
        }
        container.innerHTML = list
            .map((item, idx) => {
                const path = `shopping:${idx}`;
                const noteEmpty = !item.note || !item.note.trim();
                return `
                    <div class="timeline-item ${isItemChecked(item) ? 'completed' : ''}" data-idx="${idx}" data-check-id="${S.escHtml(item.id)}">
                        <div class="drag-handle">⋮⋮</div>
                        <div class="checkbox-wrapper" data-action="toggle-check" data-path="${path}"><div class="custom-checkbox"></div></div>
                        <div class="content-box">
                            <div class="item-title"><span class="editable" contenteditable="true" data-path="${path}" data-field="title">${S.escHtml(item.title)}</span></div>
                            <div class="item-note editable ${noteEmpty ? 'note-empty' : ''}" contenteditable="true" data-placeholder="備註（給誰買/價位）..." data-path="${path}" data-field="note">${S.escHtml(item.note)}</div>
                        </div>
                        <div class="right-action-group">
                            ${buildLinksAndPhotoHtml(item, 'shopping', path, false)}
                            <div class="action-box delete-box" data-action="del-shopping" data-path="${path}"><span class="material-icons-round" style="font-size:14px; color:var(--danger-color);">delete</span></div>
                        </div>
                    </div>`;
            })
            .join('');
    }

    // ---------------------------------------------------------------------
    // 5. 預算與分帳分頁
    // ---------------------------------------------------------------------
    function renderBudgetTab() {
        const payers = currentTrip.budget.payers || [];
        const tagsEl = $('payer-tags-container');
        tagsEl.innerHTML = payers
            .map(
                (p, idx) => `
                <div class="payer-tag">
                    ${S.escHtml(p)}
                    <span class="payer-del-btn" data-action="del-payer" data-idx="${idx}" style="color:var(--danger-color); cursor:pointer;">×</span>
                </div>`
            )
            .join('');

        // 按時間新到舊排序顯示
        currentTrip.budget.items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        const tbody = $('budget-tbody');
        const mainCurr = currentTrip.meta.currency || 'JPY';

        tbody.innerHTML = currentTrip.budget.items
            .map((row, idx) => {
                const dt = new Date(row.ts || Date.now());
                const dispDate = `${dt.getMonth() + 1}/${dt.getDate()}`;
                const tzOff = dt.getTimezoneOffset() * 60000;
                const localISO = new Date(dt - tzOff).toISOString().slice(0, 16);
                const path = `budget:${idx}`;
                const payerOpts = payers
                    .map((p) => `<option value="${S.escHtml(p)}" ${p === row.payer ? 'selected' : ''}>${S.escHtml(p)}</option>`)
                    .join('');
                const currList = mainCurr === 'TWD' ? ['TWD'] : ['TWD', mainCurr];
                if (!currList.includes(row.currency)) currList.push(row.currency);
                const currOpts = currList
                    .map((c) => `<option value="${S.escHtml(c)}" ${c === row.currency ? 'selected' : ''}>${S.escHtml(c)}</option>`)
                    .join('');

                const imgIds = row.imageIds || [];
                let receiptHtml = '';
                if (imgIds.length > 0) {
                    const badge = imgIds.length > 1 ? `<div class="album-count-badge">+${imgIds.length - 1}</div>` : '';
                    receiptHtml = `
                        <div class="action-box has-photo photo-box" style="margin:0 auto;" data-action="open-album" data-path="${path}">
                            <div class="photo-thumb-wrap"><img class="lazy-trip-img" data-img-id="${S.escHtml(imgIds[0])}" alt="發票">${badge}</div>
                            <div class="img-add-badge" data-action="upload-img" data-path="${path}">+</div>
                        </div>`;
                } else {
                    receiptHtml = `<div class="receipt-box" data-action="upload-img" data-path="${path}"><span class="material-icons-round" style="font-size:13px; color:var(--text-muted);">add_a_photo</span></div>`;
                }

                return `
                    <tr>
                        <td style="position:relative; overflow:hidden;">
                            <div style="font-weight:800; color:var(--text-muted); font-size:11px;">${S.escHtml(dispDate)}</div>
                            <input type="datetime-local" class="real-date-input" data-path="${path}" data-field="ts" value="${S.escHtml(localISO)}" style="position:absolute; inset:0; opacity:0; cursor:pointer;">
                        </td>
                        <td><input type="text" class="budget-name-input" data-path="${path}" data-field="name" value="${S.escHtml(row.name)}"></td>
                        <td><select class="payer-select" data-path="${path}" data-field="payer">${payerOpts}</select></td>
                        <td>
                            <button type="button" class="split-select" data-action="edit-split" data-idx="${idx}" style="cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${S.escHtml(formatSplitLabel(row))}</button>
                        </td>
                        <td style="white-space:nowrap;">
                            <select class="curr-select" data-path="${path}" data-field="currency">${currOpts}</select>
                            <input type="text" inputmode="decimal" class="amount-input" data-path="${path}" data-field="amount" value="${(Number(row.amount) || 0).toLocaleString('en-US')}">
                        </td>
                        <td>
                            <div style="display:flex; align-items:center; justify-content:center; gap:2px;">
                                ${receiptHtml}
                                <span class="material-icons-round edit-only" data-action="del-budget" data-idx="${idx}" style="font-size:16px; color:var(--danger-color); cursor:pointer;">delete</span>
                            </div>
                        </td>
                    </tr>`;
            })
            .join('');

        renderBudgetSummary();
    }

    function renderBudgetSummary() {
        const resEl = $('budget-result');
        if (!currentTrip || !resEl) return;
        const summary = S.calculateBudgetSummary(currentTrip.budget, allRatesToTWD);
        const fmt = (n) => '$' + Math.round(n).toLocaleString('en-US');

        if (!currentTrip.budget.payers.length) {
            resEl.innerHTML = `<div style="font-size:12px; color:var(--text-muted);">請先新增付款人！</div>`;
            return;
        }

        const maxTotal = Math.max(1, ...summary.perPerson.map((x) => x.total));
        let html = `
            <div style="font-size:13px; font-weight:800; margin-bottom:4px; color:var(--primary-color);">結算金額（約略 NT$）</div>
            <div style="font-size:11.5px; margin-bottom:8px; font-weight:700;">總支出：${fmt(summary.totalTWD)}（公費池：${fmt(summary.sharedTotalTWD)}）</div>
            <div style="font-size:12px; font-weight:800; color:var(--primary-color); margin-bottom:6px;">每人花費</div>`;

        summary.perPerson.forEach((x) => {
            const pct = Math.max(2, Math.round((x.total / maxTotal) * 100));
            html += `
                <div style="background:rgba(128,128,128,0.08); border-radius:12px; padding:8px 10px; margin-bottom:6px;">
                    <div class="flex-between">
                        <span style="font-size:13px; font-weight:800; color:var(--accent-color);">${S.escHtml(x.name)}</span>
                        <span style="font-size:15px; font-weight:800;">${fmt(x.total)}</span>
                    </div>
                    <div style="height:4px; border-radius:4px; background:rgba(128,128,128,0.16); margin:6px 0;">
                        <div style="height:100%; width:${pct}%; border-radius:4px; background:var(--accent-color); opacity:0.75;"></div>
                    </div>
                    <div style="font-size:10.5px; color:var(--text-muted); font-weight:700;">
                        公費分攤 ${fmt(x.share)} ＋ 個人 ${fmt(x.personal)} ｜ 實際先墊 ${fmt(x.paid)}
                    </div>
                </div>`;
        });

        html += `<div style="font-size:12px; font-weight:800; color:var(--primary-color); margin:10px 0 6px;">誰給誰</div>`;
        if (summary.settlements.length === 0) {
            html += `<div style="color:#10b981; font-weight:800; font-size:12px;">✅ 目前公費無欠款，大家互不相欠！</div>`;
        } else {
            summary.settlements.forEach((st) => {
                html += `
                    <div style="background:rgba(220,38,38,0.07); padding:7px 10px; border-radius:10px; margin-bottom:5px; font-size:12.5px; font-weight:700;">
                        <span style="color:var(--danger-color); font-weight:800;">${S.escHtml(st.from)}</span> 應給
                        <span style="color:var(--accent-color); font-weight:800;">${S.escHtml(st.to)}</span> ${fmt(st.amount)}
                    </div>`;
            });
        }
        resEl.innerHTML = html;
    }

    // ---------------------------------------------------------------------
    // 6. 待辦分頁（預訂類 + 多人員事前準備清單）
    // ---------------------------------------------------------------------
    function renderTodoTab() {
        const bookingsEl = $('booking-list');
        const bookings = currentTrip.todo.bookings || [];
        bookingsEl.innerHTML =
            bookings
                .map((bk, idx) => {
                    const path = `booking:${idx}`;
                    const noteEmpty = !bk.note || !bk.note.trim();
                    return `
                        <div class="timeline-item ${isItemChecked(bk) ? 'completed' : ''}" data-idx="${idx}" data-check-id="${S.escHtml(bk.id)}">
                            <div class="drag-handle">⋮⋮</div>
                            <div class="checkbox-wrapper" data-action="toggle-check" data-path="${path}"><div class="custom-checkbox"></div></div>
                            <div class="content-box">
                                <div class="item-title"><span class="editable" contenteditable="true" data-path="${path}" data-field="title">${S.escHtml(bk.title)}</span></div>
                                <div class="item-note editable ${noteEmpty ? 'note-empty' : ''}" contenteditable="true" data-placeholder="備註..." data-path="${path}" data-field="note">${S.escHtml(bk.note)}</div>
                            </div>
                            <div class="right-action-group">
                                ${buildLinksAndPhotoHtml(bk, 'booking', path, false)}
                                <div class="action-box delete-box" data-action="del-booking" data-path="${path}"><span class="material-icons-round" style="font-size:14px; color:var(--danger-color);">delete</span></div>
                            </div>
                        </div>`;
                })
                .join('') || `<div style="text-align:center; padding:12px 0; font-size:12px; color:var(--text-muted);">尚無預訂項目</div>`;

        // 人員選單
        const sel = $('todo-person-select');
        const people = currentTrip.todo.people || [];
        if (!people.some((p) => p.name === activeTodoPerson)) {
            activeTodoPerson = people[0]?.name || '預設範本';
        }
        sel.innerHTML = people
            .map((p) => `<option value="${S.escHtml(p.name)}" ${p.name === activeTodoPerson ? 'selected' : ''}>${S.escHtml(p.name)}</option>`)
            .join('');

        const personIdx = people.findIndex((p) => p.name === activeTodoPerson);
        const person = people[personIdx];
        const cont = $('person-todo-container');
        if (!person) {
            cont.innerHTML = '';
            return;
        }

        cont.innerHTML = (person.categories || [])
            .map((cat, cIdx) => {
                const catPath = `todoPerson:${personIdx}:cat:${cIdx}`;
                const itemsHtml = (cat.items || [])
                    .map((ti, tIdx) => {
                        const tiPath = `${catPath}:item:${tIdx}`;
                        return `
                            <div class="timeline-item ${isItemChecked(ti) ? 'completed' : ''}" data-item-idx="${tIdx}" data-check-id="${S.escHtml(ti.id)}">
                                <div class="drag-handle">⋮⋮</div>
                                <div class="checkbox-wrapper" data-action="toggle-check" data-path="${tiPath}"><div class="custom-checkbox"></div></div>
                                <div class="content-box">
                                    <div class="item-title"><span class="editable" contenteditable="true" data-path="${tiPath}" data-field="title">${S.escHtml(ti.title)}</span></div>
                                </div>
                                <select class="luggage-select" data-path="${tiPath}" data-field="luggage">
                                    <option value="背包" ${ti.luggage === '背包' ? 'selected' : ''}>背包</option>
                                    <option value="小包包" ${ti.luggage === '小包包' ? 'selected' : ''}>小包包</option>
                                    <option value="託運" ${ti.luggage === '託運' ? 'selected' : ''}>託運</option>
                                </select>
                                <div class="right-action-group" style="max-width:none;">
                                    <div class="action-box delete-box" data-action="del-todo-item" data-path="${tiPath}"><span class="material-icons-round" style="font-size:14px; color:var(--danger-color);">delete</span></div>
                                </div>
                            </div>`;
                    })
                    .join('');

                return `
                    <div class="todo-category-block" data-person-idx="${personIdx}" data-cat-idx="${cIdx}">
                        <div class="todo-category-header flex-between">
                            <span class="editable" contenteditable="true" data-path="${catPath}" data-field="name">${S.escHtml(cat.name)}</span>
                            <div class="edit-only" style="display:flex; gap:4px;">
                                <div class="action-box" data-action="add-todo-item" data-path="${catPath}" style="background:transparent;" title="新增項目"><span class="material-icons-round" style="font-size:17px; color:var(--accent-color);">add_circle_outline</span></div>
                                <div class="action-box delete-box" data-action="del-todo-cat" data-path="${catPath}" style="background:transparent;" title="刪除分類"><span class="material-icons-round" style="font-size:17px; color:var(--danger-color);">delete</span></div>
                            </div>
                        </div>
                        <div class="todo-cat-items" data-person-idx="${personIdx}" data-cat-idx="${cIdx}">${itemsHtml}</div>
                    </div>`;
            })
            .join('');
    }

    // =====================================================================
    // 🔍 Path 解析工具（把 data-path 對應到 JSON 物件）
    // =====================================================================
    function resolveEntityByPath(path) {
        if (!path || !currentTrip) return null;
        const parts = path.split(':');
        if (parts[0] === 'day') {
            const dIdx = parseInt(parts[1], 10);
            const day = currentTrip.days[dIdx];
            if (!day) return null;
            if (parts.length === 2) return { obj: day, dIdx };
            const iIdx = parseInt(parts[3], 10);
            const item = day.items[iIdx];
            if (!item) return null;
            if (parts.length === 4) return { obj: item, dIdx, iIdx, day };
            if (parts[4] === 'sub') {
                const sIdx = parseInt(parts[5], 10);
                const sub = item.subs[sIdx];
                return sub ? { obj: sub, dIdx, iIdx, sIdx, day, item } : null;
            }
        }
        if (parts[0] === 'transport') {
            const idx = parseInt(parts[1], 10);
            return currentTrip.transport[idx] ? { obj: currentTrip.transport[idx], idx } : null;
        }
        if (parts[0] === 'hotel') {
            const idx = parseInt(parts[1], 10);
            return currentTrip.hotels[idx] ? { obj: currentTrip.hotels[idx], idx } : null;
        }
        if (parts[0] === 'shopping') {
            const idx = parseInt(parts[1], 10);
            return currentTrip.shopping[idx] ? { obj: currentTrip.shopping[idx], idx } : null;
        }
        if (parts[0] === 'budget') {
            const idx = parseInt(parts[1], 10);
            return currentTrip.budget.items[idx] ? { obj: currentTrip.budget.items[idx], idx } : null;
        }
        if (parts[0] === 'booking') {
            const idx = parseInt(parts[1], 10);
            return currentTrip.todo.bookings[idx] ? { obj: currentTrip.todo.bookings[idx], idx } : null;
        }
        if (parts[0] === 'todoPerson') {
            const pIdx = parseInt(parts[1], 10);
            const cIdx = parseInt(parts[3], 10);
            const person = currentTrip.todo.people[pIdx];
            const cat = person && person.categories[cIdx];
            if (!cat) return null;
            if (parts.length === 4) return { obj: cat, pIdx, cIdx, person };
            const tIdx = parseInt(parts[5], 10);
            const ti = cat.items[tIdx];
            return ti ? { obj: ti, pIdx, cIdx, tIdx, cat } : null;
        }
        return null;
    }

    // =====================================================================
    // 🖼️ 壓縮圖片載入與 Viewer.js 相簿
    // =====================================================================
    function hydrateVisibleThumbnails() {
        document.querySelectorAll('img.lazy-trip-img[data-img-id]').forEach(async (img) => {
            const imgId = img.dataset.imgId;
            if (!imgId || img.dataset.loaded === imgId) return;
            const dataUrl = await B.getTripImage(currentTripId, imgId);
            if (dataUrl) {
                img.onerror = function () {
                    if (img.dataset.retried === '2') return;
                    if (!img.dataset.retried && imgId.startsWith('drv:')) {
                        img.dataset.retried = '1';
                        setTimeout(() => { img.src = `${dataUrl}?retry=${Date.now()}`; }, 1200);
                    } else if (imgId.startsWith('drv:')) {
                        img.dataset.retried = '2';
                        img.src = `https://wsrv.nl/?url=drive.google.com/uc?id=${encodeURIComponent(imgId.slice(4))}`;
                    }
                };
                img.src = dataUrl;
                img.dataset.loaded = imgId;
            }
        });
    }

    async function openPhotoAlbum(path) {
        const ref = resolveEntityByPath(path);
        if (!ref || !ref.obj || !ref.obj.imageIds || !ref.obj.imageIds.length) return;

        const tempContainer = document.createElement('div');
        for (const id of ref.obj.imageIds) {
            const url = await B.getTripImage(currentTripId, id);
            if (url) {
                const img = document.createElement('img');
                img.src = url;
                img.dataset.imgId = id;
                tempContainer.appendChild(img);
            }
        }
        if (!tempContainer.children.length) {
            showToast('圖片載入失敗', true);
            return;
        }

        const viewer = new Viewer(tempContainer, {
            inline: false,
            toolbar: 1,
            navbar: tempContainer.children.length > 1 ? 1 : 0,
            title: false,
            button: true,
            viewed() {
                if (!isEditMode || isPublicView) return;
                document.querySelectorAll('.viewer-custom-delete').forEach((b) => b.remove());
                const delBtn = document.createElement('div');
                delBtn.className = 'viewer-custom-delete';
                delBtn.innerHTML = '<span class="material-icons-round" style="color:white;font-size:20px;">delete</span>';
                delBtn.style.cssText = 'position:absolute;top:18px;left:18px;z-index:99999;cursor:pointer;background:rgba(220,38,38,0.95);width:40px;height:40px;border-radius:50%;display:flex;justify-content:center;align-items:center;box-shadow:0 4px 12px rgba(0,0,0,0.3);';
                delBtn.onclick = async (e) => {
                    e.stopPropagation();
                    if (!confirm('確定要刪除這張照片嗎？')) return;
                    const idx = viewer.index || 0;
                    const imgId = ref.obj.imageIds[idx];
                    if (imgId) {
                        ref.obj.imageIds.splice(idx, 1);
                        await B.deleteTripImage(currentTripId, imgId);
                        viewer.hide();
                        renderFullTrip();
                        markDirty();
                        showToast('🗑️ 已刪除照片');
                    }
                };
                const vc = document.querySelector('.viewer-container');
                if (vc) vc.appendChild(delBtn);
            },
            hidden() {
                viewer.destroy();
            }
        });
        viewer.show();
    }

    function triggerImageUpload(path) {
        if (!isEditMode || isPublicView) return;
        const ref = resolveEntityByPath(path);
        if (!ref || !ref.obj) return;
        pendingUploadTarget = { path, ref };
        const inp = $('hidden-image-input');
        inp.value = '';
        inp.click();
    }

    async function handleImageFilesSelected(files) {
        if (!pendingUploadTarget || !files.length) return;
        const { ref } = pendingUploadTarget;
        pendingUploadTarget = null;

        setSyncStatus('sync', B.getMode() === 'firebase' ? '上傳至 Google Drive...' : '壓縮儲存照片中...');
        let uploaded = 0;

        for (const file of files) {
            try {
                const { imgId } = await B.uploadTripImage(currentTripId, file);
                if (!Array.isArray(ref.obj.imageIds)) ref.obj.imageIds = [];
                ref.obj.imageIds.push(imgId);
                uploaded++;
            } catch (err) {
                showToast(err.message || '圖片上傳失敗', true);
                break;
            }
        }
        if (uploaded > 0) {
            renderFullTrip();
            markDirty();
            showToast(B.getMode() === 'firebase' ? `✅ 已存入你的 Google 雲端硬碟（${uploaded} 張）` : `✅ 已儲存 ${uploaded} 張照片`);
        } else {
            setSyncStatus('cloud_done', '已就緒');
        }
    }

    function formatSplitLabel(row) {
        if (row.split === '個人') return '個人';
        if (row.split === '指定') {
            const members = (row.splitMembers || []).filter(Boolean);
            if (members.length === 1 && members[0] !== row.payer) return `代墊 ${members[0]}`;
            if (members.length === 1) return '個人';
            if (members.length > 1) return `指定 ${members.length}人`;
        }
        return '平分';
    }

    function openBudgetSplitModal(idx) {
        const row = currentTrip && currentTrip.budget.items[idx];
        if (!row) return;
        const payers = currentTrip.budget.payers || [];
        const selectedSet = new Set(
            row.split === '指定' && row.splitMembers && row.splitMembers.length
                ? row.splitMembers
                : row.split === '個人'
                ? [row.payer]
                : payers
        );

        const checksHtml = payers
            .map(
                (p) => `
                <label class="chip-check">
                    <input type="checkbox" class="split-member-cb" value="${S.escHtml(p)}" ${selectedSet.has(p) ? 'checked' : ''}>
                    <span>${S.escHtml(p)}${p === row.payer ? ' (付款人)' : ''}</span>
                </label>`
            )
            .join('');

        openModal(
            `
            <div class="modal-title">
                <span>💸 分攤與代墊設定</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>
            <div style="font-size:12px; color:var(--text-muted); font-weight:700; margin-bottom:10px;">
                項目：<b>${S.escHtml(row.name || '未命名')}</b>（付款人：${S.escHtml(row.payer)}）
            </div>
            <div style="display:flex; gap:8px; margin-bottom:12px;">
                <button type="button" class="modal-btn" id="sp-all" style="padding:9px; font-size:12.5px;">全員平分</button>
                <button type="button" class="modal-btn" id="sp-self" style="padding:9px; font-size:12.5px;">個人自付</button>
            </div>
            <div class="form-group">
                <label class="form-label">或自行勾選實際消費／被代墊的旅伴：</label>
                <div class="chip-check-list">${checksHtml}</div>
                <div style="font-size:11px; color:var(--text-muted); margin-top:8px; line-height:1.5;">
                    💡 小技巧：只勾選<b>另一位旅伴</b>代表「幫他 100% 代墊」；勾選 2 位以上則由這幾位平均分攤！
                </div>
            </div>
            <div class="modal-btn-row">
                <button class="modal-btn" id="m-cancel">取消</button>
                <button class="modal-btn primary" id="sp-apply">套用分攤</button>
            </div>`,
            true
        );
        $('m-close').onclick = closeModal;
        $('m-cancel').onclick = closeModal;
        $('sp-all').onclick = () => {
            row.split = '平分';
            row.splitMembers = [];
            renderBudgetTab();
            markDirty();
            closeModal();
        };
        $('sp-self').onclick = () => {
            row.split = '個人';
            row.splitMembers = [];
            renderBudgetTab();
            markDirty();
            closeModal();
        };
        $('sp-apply').onclick = () => {
            const chosen = Array.from(document.querySelectorAll('.split-member-cb:checked')).map((c) => c.value);
            if (!chosen.length) {
                showToast('請至少勾選一位分攤人', true);
                return;
            }
            if (chosen.length === payers.length) {
                row.split = '平分';
                row.splitMembers = [];
            } else if (chosen.length === 1 && chosen[0] === row.payer) {
                row.split = '個人';
                row.splitMembers = [];
            } else {
                row.split = '指定';
                row.splitMembers = chosen;
            }
            renderBudgetTab();
            markDirty();
            closeModal();
        };
    }

    // =====================================================================
    // 🔍 全域快速搜尋彈窗（跨 6 大分頁一鍵跳轉）
    // =====================================================================
    function openSearchModal() {
        if (!currentTrip) return;
        openModal(
            `
            <div class="modal-title">
                <span>🔍 搜尋行程與清單</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>
            <input id="global-search-input" class="form-input" placeholder="輸入地點、店名、飯店、採買或待辦關鍵字..." autocomplete="off">
            <div id="global-search-results" style="margin-top:12px; max-height:52vh; overflow-y:auto;"></div>`,
            true
        );
        $('m-close').onclick = closeModal;
        const inp = $('global-search-input');
        const out = $('global-search-results');

        const runSearch = () => {
            const q = inp.value.trim().toLowerCase();
            if (!q) {
                out.innerHTML = `<div style="text-align:center; padding:18px; font-size:12px; color:var(--text-muted); font-weight:700;">輸入關鍵字即時搜尋行程、交通、住宿、購物、記帳與待辦</div>`;
                return;
            }
            const hits = [];
            (currentTrip.days || []).forEach((d, dIdx) => {
                (d.items || []).forEach((it) => {
                    if ((it.title + ' ' + it.note).toLowerCase().includes(q)) {
                        hits.push({ badge: `行程 Day ${dIdx + 1}`, title: it.title || '未命名', sub: it.note, tab: 'tab-itinerary', dayIdx: dIdx });
                    }
                    (it.subs || []).forEach((sub) => {
                        if ((sub.title + ' ' + sub.note).toLowerCase().includes(q)) {
                            hits.push({ badge: `子地點 Day ${dIdx + 1}`, title: sub.title || '未命名', sub: `${it.title} · ${sub.note}`, tab: 'tab-itinerary', dayIdx: dIdx });
                        }
                    });
                });
            });
            (currentTrip.transport || []).forEach((t) => {
                if ((t.title + ' ' + t.note).toLowerCase().includes(q)) {
                    hits.push({ badge: '交通', title: t.title, sub: t.note, tab: 'tab-transport' });
                }
            });
            (currentTrip.hotels || []).forEach((h) => {
                if ((h.header + ' ' + h.name + ' ' + h.note).toLowerCase().includes(q)) {
                    hits.push({ badge: '住宿', title: h.name || h.header, sub: h.note, tab: 'tab-hotel' });
                }
            });
            (currentTrip.shopping || []).forEach((s) => {
                if ((s.title + ' ' + s.note).toLowerCase().includes(q)) {
                    hits.push({ badge: '購物', title: s.title, sub: s.note, tab: 'tab-shopping' });
                }
            });
            (currentTrip.budget?.items || []).forEach((b) => {
                if ((b.name + ' ' + b.payer).toLowerCase().includes(q)) {
                    hits.push({ badge: '記帳', title: b.name, sub: `${b.payer} · ${b.currency} ${b.amount}`, tab: 'tab-budget' });
                }
            });
            (currentTrip.todo?.bookings || []).forEach((bk) => {
                if ((bk.title + ' ' + bk.note).toLowerCase().includes(q)) {
                    hits.push({ badge: '預訂待辦', title: bk.title, sub: bk.note, tab: 'tab-todo' });
                }
            });
            (currentTrip.todo?.people || []).forEach((p) => {
                (p.categories || []).forEach((c) => {
                    (c.items || []).forEach((ti) => {
                        if (ti.title.toLowerCase().includes(q)) {
                            hits.push({ badge: `準備 (${p.name})`, title: ti.title, sub: `${c.name} · ${ti.luggage}`, tab: 'tab-todo', person: p.name });
                        }
                    });
                });
            });

            if (!hits.length) {
                out.innerHTML = `<div style="text-align:center; padding:18px; font-size:12.5px; color:var(--text-muted); font-weight:700;">找不到符合「${S.escHtml(inp.value.trim())}」的內容</div>`;
                return;
            }
            out.innerHTML = hits
                .slice(0, 40)
                .map(
                    (h, idx) => `
                    <div class="member-row search-hit-row" data-hit-idx="${idx}" style="cursor:pointer;">
                        <div style="min-width:0; flex:1;">
                            <div style="font-size:13px; font-weight:800; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${S.escHtml(h.title)}</div>
                            ${h.sub ? `<div style="font-size:11px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${S.escHtml(h.sub)}</div>` : ''}
                        </div>
                        <span class="trip-badge" style="background:rgba(2,132,199,0.14); color:var(--accent-color); flex-shrink:0;">${S.escHtml(h.badge)}</span>
                    </div>`
                )
                .join('');

            out.querySelectorAll('.search-hit-row').forEach((row) => {
                row.onclick = () => {
                    const h = hits[parseInt(row.dataset.hitIdx, 10)];
                    closeModal();
                    if (h.dayIdx !== undefined) {
                        activeDayIndex = h.dayIdx;
                        renderItineraryTab();
                    }
                    if (h.person) {
                        activeTodoPerson = h.person;
                        renderTodoTab();
                    }
                    switchTabWithPrivacyCheck(h.tab);
                };
            });
        };

        inp.addEventListener('input', runSearch);
        setTimeout(() => { inp.focus(); runSearch(); }, 40);
    }

    // =====================================================================
    // 🧭 智慧 Google 地圖導航網址建構（優先使用附加的 Maps 連結＋自動清洗備註括號）
    // =====================================================================
    function findAttachedMapsLink(links) {
        return (links || []).find((u) => /google\.[^/]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps/i.test(u)) || '';
    }

    function cleanPlaceNameForMaps(raw) {
        return String(raw || '')
            .replace(/^(?:早餐|午餐|晚餐|宵夜|下午茶|點心|逛街|購物|交通|入住|退房|飯店|景點|集合)[：:\s]+/i, '')
            .replace(/[（(][^）)]*[）)]/g, '')
            .replace(/[【\[][^】\]]*[】\]]/g, '')
            .trim();
    }

    function buildItemGoogleMapsUrl(dIdx, iIdx) {
        const day = currentTrip.days[dIdx];
        if (!day || !day.items[iIdx]) return '#';
        const cur = day.items[iIdx];
        const attachedMap = findAttachedMapsLink(cur.links);
        if (attachedMap) return attachedMap;

        const title = cleanPlaceNameForMaps(cur.title) || (cur.title || '').trim();
        if (!title) return '#';

        let origin = '';
        let dest = title;
        const match = title.match(/(.+?)\s*(?:到|->|to|至)\s*(.+)/i);
        if (match) {
            origin = cleanPlaceNameForMaps(match[1]);
            dest = cleanPlaceNameForMaps(match[2]);
        } else if (iIdx > 0) {
            const prevTitle = cleanPlaceNameForMaps(day.items[iIdx - 1].title);
            const pm = prevTitle.match(/(.+?)\s*(?:到|->|to|至)\s*(.+)/i);
            origin = pm ? cleanPlaceNameForMaps(pm[2]) : prevTitle;
        }

        let mode = 'transit';
        if (cur.transportMode === 'directions_walk') mode = 'walking';
        if (cur.transportMode === 'directions_car' || cur.transportMode === 'two_wheeler') mode = 'driving';

        let url = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=${mode}`;
        if (origin && origin !== '輸入行程名稱') url += `&origin=${encodeURIComponent(origin)}`;
        return url;
    }

    function openExternalUrl(url) {
        if (!S.isSafeUrl(url)) {
            showToast('無效或不安全的網址', true);
            return;
        }
        window.open(url, '_blank', 'noopener,noreferrer');
    }

    // =====================================================================
    // 🔀 SortableJS 拖曳排序初始化
    // =====================================================================
    function destroySortables() {
        sortableInstances.forEach((inst) => {
            try { inst.destroy(); } catch (e) {}
        });
        sortableInstances = [];
    }

    function initSortables() {
        destroySortables();
        if (!isEditMode || typeof Sortable === 'undefined') return;

        // 1. 行程項目排序（支援同天凍結時間重排 ＋ 電腦多日看板直接跨天拖曳！）
        document.querySelectorAll('.day-items-list').forEach((el) => {
            sortableInstances.push(
                new Sortable(el, {
                    animation: 150,
                    draggable: '.timeline-item',
                    handle: '.drag-handle',
                    group: 'itinerary-days-shared',
                    forceFallback: true,
                    fallbackClass: 'sortable-drag',
                    fallbackOnBody: true,
                    onEnd(evt) {
                        const fromD = parseInt(evt.from.dataset.dayIdx, 10);
                        const toD = parseInt(evt.to.dataset.dayIdx, 10);
                        if (fromD === toD) {
                            if (evt.oldIndex === evt.newIndex) return;
                            S.reorderDayItemsFreezingStarts(currentTrip.days[fromD].items, evt.oldIndex, evt.newIndex);
                        } else {
                            const [moved] = currentTrip.days[fromD].items.splice(evt.oldIndex, 1);
                            if (!moved) return;
                            const targetArr = currentTrip.days[toD].items;
                            const insertAt = Math.min(Math.max(0, evt.newIndex), targetArr.length);
                            targetArr.splice(insertAt, 0, moved);
                            showToast(`✅ 已跨天移至 Day ${toD + 1}`);
                        }
                        renderItineraryTab();
                        initSortables();
                        hydrateVisibleThumbnails();
                        markDirty();
                    }
                })
            );
        });

        // 2. 子地點排序（支援同一天跨行程搬移）
        document.querySelectorAll('.sub-items-container').forEach((el) => {
            sortableInstances.push(
                new Sortable(el, {
                    animation: 150,
                    draggable: '.sub-item',
                    handle: '.sub-drag-handle',
                    group: 'sub-items-shared',
                    forceFallback: true,
                    fallbackClass: 'sortable-drag',
                    fallbackOnBody: true,
                    onEnd(evt) {
                        const fromD = parseInt(evt.from.dataset.dayIdx, 10);
                        const fromI = parseInt(evt.from.dataset.itemIdx, 10);
                        const toD = parseInt(evt.to.dataset.dayIdx, 10);
                        const toI = parseInt(evt.to.dataset.itemIdx, 10);
                        const [moved] = currentTrip.days[fromD].items[fromI].subs.splice(evt.oldIndex, 1);
                        currentTrip.days[toD].items[toI].subs.splice(evt.newIndex, 0, moved);
                        currentTrip.days[toD].items[toI].subsCollapsed = false;
                        renderItineraryTab();
                        initSortables();
                        hydrateVisibleThumbnails();
                        markDirty();
                    }
                })
            );
        });

        // 3. 購物清單排序
        const shopEl = $('shopping-list');
        if (shopEl) {
            sortableInstances.push(
                new Sortable(shopEl, {
                    animation: 150,
                    draggable: '.timeline-item',
                    handle: '.drag-handle',
                    forceFallback: true,
                    fallbackClass: 'sortable-drag',
                    fallbackOnBody: true,
                    onEnd(evt) {
                        if (evt.oldIndex === evt.newIndex) return;
                        const [m] = currentTrip.shopping.splice(evt.oldIndex, 1);
                        currentTrip.shopping.splice(evt.newIndex, 0, m);
                        renderShoppingTab();
                        initSortables();
                        hydrateVisibleThumbnails();
                        markDirty();
                    }
                })
            );
        }

        // 4. 預訂類排序
        const bookEl = $('booking-list');
        if (bookEl) {
            sortableInstances.push(
                new Sortable(bookEl, {
                    animation: 150,
                    draggable: '.timeline-item',
                    handle: '.drag-handle',
                    forceFallback: true,
                    fallbackClass: 'sortable-drag',
                    fallbackOnBody: true,
                    onEnd(evt) {
                        if (evt.oldIndex === evt.newIndex) return;
                        const [m] = currentTrip.todo.bookings.splice(evt.oldIndex, 1);
                        currentTrip.todo.bookings.splice(evt.newIndex, 0, m);
                        renderTodoTab();
                        initSortables();
                        hydrateVisibleThumbnails();
                        markDirty();
                    }
                })
            );
        }

        // 5. 待辦分類內排序
        document.querySelectorAll('.todo-cat-items').forEach((el) => {
            const pIdx = parseInt(el.dataset.personIdx, 10);
            const cIdx = parseInt(el.dataset.catIdx, 10);
            sortableInstances.push(
                new Sortable(el, {
                    animation: 150,
                    draggable: '.timeline-item',
                    handle: '.drag-handle',
                    forceFallback: true,
                    fallbackClass: 'sortable-drag',
                    fallbackOnBody: true,
                    onEnd(evt) {
                        if (evt.oldIndex === evt.newIndex) return;
                        const list = currentTrip.todo.people[pIdx].categories[cIdx].items;
                        const [m] = list.splice(evt.oldIndex, 1);
                        list.splice(evt.newIndex, 0, m);
                        renderTodoTab();
                        initSortables();
                        markDirty();
                    }
                })
            );
        });
    }

    // =====================================================================
    // 🤝 分享與協作彈窗 / 行程設定 / 移動天數 / 列印 PDF / MOZE 匯入
    // =====================================================================
    function openShareModal() {
        const days = currentTrip.days || [];
        const ps = currentTrip.meta && currentTrip.meta.publicShare;
        const activeShareUrl =
            ps && ps.active && ps.token
                ? `${window.location.origin + window.location.pathname}?view=${ps.token}&openExternalBrowser=1`
                : '';
        const selectedDaysSet = new Set(
            ps && ps.active && Array.isArray(ps.days) ? ps.days : days.map((_, idx) => idx)
        );

        const dayChecks = days
            .map(
                (d, idx) => `
                <label class="chip-check">
                    <input type="checkbox" class="share-day-cb" value="${idx}" ${selectedDaysSet.has(idx) ? 'checked' : ''}>
                    <span>Day ${idx + 1}</span>
                </label>`
            )
            .join('');

        const memberRows = Object.entries(currentMembers)
            .map(([uid, m]) => {
                const isMe = currentUser && uid === currentUser.uid;
                const canRemove = currentTripRole === 'owner' && m.role !== 'owner';
                return `
                    <div class="member-row">
                        <div style="min-width:0;">
                            <div style="font-size:13px; font-weight:800;">${S.escHtml(m.name || '旅人')} ${isMe ? '(你)' : ''}</div>
                            <div style="font-size:10.5px; color:var(--text-muted);">${S.escHtml(m.email || '')} · ${m.role === 'owner' ? '擁有者' : '協作旅伴'}</div>
                        </div>
                        ${canRemove ? `<button class="icon-chip-btn danger btn-remove-member" data-uid="${S.escHtml(uid)}" title="移除旅伴"><span class="material-icons-round" style="font-size:16px;">person_remove</span></button>` : ''}
                    </div>`;
            })
            .join('');

        openModal(`
            <div class="modal-title">
                <span>🔗 分享與旅伴協作</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>

            <div style="background:rgba(2,132,199,0.08); border-radius:16px; padding:12px; margin-bottom:14px;">
                <div style="font-size:13.5px; font-weight:800; margin-bottom:4px;">👁️ 公開唯讀分享連結（免登入・自動同步更新）</div>
                <div style="font-size:11px; color:var(--text-muted); font-weight:700; margin-bottom:8px;">
                    固定同一組網址！之後編輯存檔會自動同步最新內容（僅公開勾選的天數，不外洩記帳、待辦與住宿）。
                </div>
                <div class="chip-check-list" style="margin-bottom:10px;">${dayChecks}</div>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    <button class="modal-btn primary" id="btn-gen-readonly" style="flex:1; padding:10px;">${activeShareUrl ? '更新公開天數與網址' : '開啟並產生唯讀分享網址'}</button>
                    ${activeShareUrl ? `<button class="modal-btn" id="btn-revoke-readonly" style="flex:0 0 auto; padding:10px 12px; color:var(--danger-color);">關閉分享</button>` : ''}
                </div>
                <div id="readonly-url-out" class="${activeShareUrl ? '' : 'hidden'}"></div>
            </div>

            <div style="background:rgba(128,128,128,0.08); border-radius:16px; padding:12px;">
                <div style="font-size:13.5px; font-weight:800; margin-bottom:4px;">🤝 邀請旅伴共同編輯（需登入 Google）</div>
                <div style="font-size:11px; color:var(--text-muted); font-weight:700; margin-bottom:8px;">
                    對方打開邀請連結並登入 Google 帳號後，即可即時同步編輯完整行程、記帳與待辦。
                </div>
                ${
                    currentTripRole === 'owner'
                        ? `<div style="display:flex; gap:6px; flex-wrap:wrap;">
                               <button class="modal-btn" id="btn-gen-invite" style="flex:1; padding:10px; background:var(--primary-color); color:#fff;">產生 7 天協作邀請網址</button>
                               <button class="modal-btn" id="btn-revoke-invites" style="flex:0 0 auto; padding:10px 12px; color:var(--danger-color);" title="讓先前發出的所有邀請連結立即失效">作廢舊連結</button>
                           </div>
                           <div style="font-size:10.5px; color:var(--text-muted); margin-top:6px; font-weight:700;">🔒 邀請連結預設 ${B.INVITE_DAYS} 天自動過期，且已附 LINE 自動外開瀏覽器參數。</div>
                           <div id="invite-url-out" class="hidden"></div>`
                        : `<div style="font-size:11px; color:var(--text-muted); font-weight:700;">※ 僅行程擁有者可產生或作廢協作邀請連結。</div>`
                }
                <div style="font-size:12px; font-weight:800; margin:12px 0 6px;">目前協作成員（${Object.keys(currentMembers).length || 1}）</div>
                <div id="share-members-list">${memberRows || '<div style="font-size:12px;color:var(--text-muted);">僅自己（本機體驗模式）</div>'}</div>
            </div>
        `);

        $('m-close').onclick = closeModal;

        const renderCopyBox = (containerId, url) => {
            const box = $(containerId);
            box.classList.remove('hidden');
            box.innerHTML = `
                <div class="share-url-box">
                    <input type="text" readonly value="${S.escHtml(url)}">
                    <button class="manual-save-btn" style="background:var(--accent-color); height:28px;" data-copy="${S.escHtml(url)}">複製</button>
                </div>`;
            box.querySelector('button').onclick = () => copyText(url);
        };

        if (activeShareUrl) {
            renderCopyBox('readonly-url-out', activeShareUrl);
        }

        $('btn-gen-readonly').onclick = async () => {
            const selected = Array.from(document.querySelectorAll('.share-day-cb:checked')).map((c) => parseInt(c.value, 10));
            if (!selected.length) {
                showToast('請至少勾選一天行程', true);
                return;
            }
            try {
                $('btn-gen-readonly').disabled = true;
                $('btn-gen-readonly').textContent = '同步中...';
                const url = await B.createPublicShare(currentTripId, currentTrip, selected, currentUser, false);
                renderCopyBox('readonly-url-out', url);
                copyText(url);
            } catch (err) {
                showToast(err.message || '產生失敗', true);
            } finally {
                $('btn-gen-readonly').disabled = false;
                $('btn-gen-readonly').textContent = '更新公開天數與網址';
            }
        };

        const revPub = $('btn-revoke-readonly');
        if (revPub) {
            revPub.onclick = async () => {
                if (!confirm('確定要關閉公開唯讀分享嗎？原本發出的網址將立刻失效。')) return;
                try {
                    await B.revokePublicShare(currentTripId, currentTrip);
                    showToast('🚫 已關閉公開唯讀分享');
                    closeModal();
                } catch (err) {
                    showToast(err.message || '關閉失敗', true);
                }
            };
        }

        const invBtn = $('btn-gen-invite');
        if (invBtn) {
            invBtn.onclick = async () => {
                try {
                    invBtn.disabled = true;
                    invBtn.textContent = '產生中...';
                    const res = await B.createInviteLink(currentTripId, currentTrip.meta, currentUser);
                    renderCopyBox('invite-url-out', res.url);
                    copyText(res.url);
                } catch (err) {
                    showToast(err.message || '產生邀請失敗', true);
                } finally {
                    invBtn.disabled = false;
                    invBtn.textContent = '產生 7 天協作邀請網址';
                }
            };
        }

        const revBtn = $('btn-revoke-invites');
        if (revBtn) {
            revBtn.onclick = async () => {
                if (!confirm('確定要作廢所有先前產生的邀請連結嗎？\n（已加入的旅伴不受影響，但舊邀請網址將無法再加入）')) return;
                try {
                    const cnt = await B.revokeAllInvites(currentTripId);
                    showToast(cnt > 0 ? `🚫 已作廢 ${cnt} 個舊邀請連結` : '目前沒有作用中的舊邀請連結');
                } catch (err) {
                    showToast(err.message || '作廢失敗', true);
                }
            };
        }

        document.querySelectorAll('.btn-remove-member').forEach((btn) => {
            btn.onclick = async () => {
                if (!confirm('確定要移除此旅伴的編輯權限嗎？')) return;
                await B.removeMember(currentTripId, btn.dataset.uid);
                showToast('已移除旅伴權限');
                closeModal();
            };
        });
    }

    function copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => showToast('✅ 網址已複製到剪貼簿！')).catch(() => {
                openPromptModal({ title: '手動複製網址', label: '請長按全選複製下方網址', defaultValue: text, confirmText: '完成' });
            });
        } else {
            openPromptModal({ title: '手動複製網址', label: '請長按全選複製下方網址', defaultValue: text, confirmText: '完成' });
        }
    }

    function openTripSettingsModal() {
        let selectedCover = currentTrip.meta.coverUrl || '';
        const coverHtml = S.COVER_PRESETS.map(
            (c) => `
            <div class="cover-opt ${c.url === selectedCover ? 'selected' : ''}" data-url="${S.escHtml(c.url)}" style="${c.url ? `background-image:url('${S.escHtml(c.url)}')` : 'background:linear-gradient(135deg,#3f3f46,#18181b)'}">
                <span>${S.escHtml(c.name)}</span>
            </div>`
        ).join('');
        const currOpts = S.CURRENCY_PRESETS.map(
            (c) => `<option value="${c}" ${c === currentTrip.meta.currency ? 'selected' : ''}>${c}</option>`
        ).join('');

        openModal(`
            <div class="modal-title">
                <span>⚙️ 行程設定</span>
                <span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span>
            </div>
            <div class="form-group">
                <label class="form-label">主要外幣</label>
                <select id="s-curr" class="form-select">${currOpts}</select>
            </div>
            <div class="form-group">
                <label class="form-label">封面圖片風格</label>
                <div class="cover-picker" id="s-cover-picker">${coverHtml}</div>
            </div>
            <div class="form-group">
                <label class="form-label">自訂封面圖片網址（選填）</label>
                <input id="s-cover-url" class="form-input" placeholder="https://..." value="${S.escHtml(selectedCover)}">
            </div>
            <div class="form-group">
                <label class="form-label">分頁隱私密碼（選填，留空則不額外上鎖）</label>
                <input id="s-pin" class="form-input" inputmode="numeric" maxlength="8" placeholder="例如：4位數字（留空代表免密碼）" value="${S.escHtml(currentTrip.meta.privacyPin || '')}">
            </div>
            <div class="modal-btn-row">
                <button class="modal-btn" id="m-cancel">取消</button>
                <button class="modal-btn primary" id="m-save">套用設定</button>
            </div>
        `);

        $('m-close').onclick = closeModal;
        $('m-cancel').onclick = closeModal;
        $('s-cover-picker').querySelectorAll('.cover-opt').forEach((el) => {
            el.onclick = () => {
                $('s-cover-picker').querySelectorAll('.cover-opt').forEach((x) => x.classList.remove('selected'));
                el.classList.add('selected');
                selectedCover = el.dataset.url;
                $('s-cover-url').value = selectedCover;
            };
        });
        $('m-save').onclick = () => {
            const customCover = $('s-cover-url').value.trim();
            if (customCover && !S.isSafeUrl(customCover)) {
                showToast('封面網址需以 http:// 或 https:// 開頭', true);
                return;
            }
            currentTrip.meta.currency = $('s-curr').value || 'JPY';
            currentTrip.meta.coverUrl = customCover;
            currentTrip.meta.privacyPin = $('s-pin').value.trim();
            renderFullTrip();
            markDirty();
            closeModal();
            showToast('✅ 已更新行程設定');
        };
    }

    function openMoveItemModal(dIdx, iIdx) {
        const days = currentTrip.days || [];
        if (days.length <= 1) {
            showToast('目前只有一天行程，沒有其他天可以移動');
            return;
        }
        const rows = days
            .map((d, idx) => {
                const isSame = idx === dIdx;
                return `<div class="member-row" data-target-day="${idx}" style="${isSame ? 'opacity:0.45;' : 'cursor:pointer;'}">
                    <span style="font-size:13.5px; font-weight:800;">${S.escHtml(d.title)}</span>
                    ${isSame ? '<span style="font-size:11px; color:var(--text-muted);">目前所在</span>' : '<span class="material-icons-round" style="font-size:18px;">arrow_forward</span>'}
                </div>`;
            })
            .join('');

        openModal(
            `<div class="modal-title"><span>移動行程到哪一天？</span><span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span></div>${rows}`,
            true
        );
        $('m-close').onclick = closeModal;
        document.querySelectorAll('[data-target-day]').forEach((row) => {
            const target = parseInt(row.dataset.targetDay, 10);
            if (target === dIdx) return;
            row.onclick = () => {
                const [moved] = currentTrip.days[dIdx].items.splice(iIdx, 1);
                currentTrip.days[target].items.push(moved);
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
                closeModal();
                showToast(`已移動至 Day ${target + 1}`);
            };
        });
    }

    function openMoveSubModal(dIdx, iIdx, sIdx) {
        const days = currentTrip.days || [];
        const renderDayStep = () => {
            const rows = days
                .map(
                    (d, idx) => `
                    <div class="member-row" data-pick-day="${idx}" style="cursor:pointer;">
                        <span style="font-size:13.5px; font-weight:800;">${S.escHtml(d.title)}</span>
                        <span style="font-size:11px; color:var(--text-muted);">${idx === dIdx ? '目前所在天' : `${d.items.length} 個行程`}</span>
                    </div>`
                )
                .join('');
            openModal(`<div class="modal-title"><span>子地點要搬到哪一天？</span><span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span></div>${rows}`, true);
            $('m-close').onclick = closeModal;
            document.querySelectorAll('[data-pick-day]').forEach((r) => {
                r.onclick = () => renderParentStep(parseInt(r.dataset.pickDay, 10));
            });
        };

        const renderParentStep = (targetDay) => {
            const parents = currentTrip.days[targetDay].items || [];
            if (!parents.length) {
                showToast('那天還沒有主行程，請先新增主行程');
                return;
            }
            const rows = parents
                .map((p, pIdx) => {
                    const isSame = targetDay === dIdx && pIdx === iIdx;
                    return `<div class="member-row" data-pick-parent="${pIdx}" style="${isSame ? 'opacity:0.45;' : 'cursor:pointer;'}">
                        <span style="font-size:13.5px; font-weight:800;">${S.escHtml(p.title || '未命名行程')}</span>
                        ${isSame ? '<span style="font-size:11px;">目前所在</span>' : '<span class="material-icons-round" style="font-size:18px;">arrow_forward</span>'}
                    </div>`;
                })
                .join('');
            openModal(
                `<div class="modal-title"><span>要掛在哪個行程底下？</span><span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span></div>
                 ${rows}
                 <button class="modal-btn" id="m-back-day" style="width:100%; margin-top:8px;">← 換一天</button>`,
                true
            );
            $('m-close').onclick = closeModal;
            $('m-back-day').onclick = renderDayStep;
            document.querySelectorAll('[data-pick-parent]').forEach((r) => {
                const targetParent = parseInt(r.dataset.pickParent, 10);
                if (targetDay === dIdx && targetParent === iIdx) return;
                r.onclick = () => {
                    const [moved] = currentTrip.days[dIdx].items[iIdx].subs.splice(sIdx, 1);
                    currentTrip.days[targetDay].items[targetParent].subs.push(moved);
                    currentTrip.days[targetDay].items[targetParent].subsCollapsed = false;
                    renderItineraryTab();
                    initSortables();
                    hydrateVisibleThumbnails();
                    markDirty();
                    closeModal();
                    showToast('已移動子地點');
                };
            });
        };
        renderDayStep();
    }

    function openPdfExportModal() {
        if (window.navigator.standalone || window.matchMedia('(display-mode: standalone)').matches) {
            alert('💡 iOS 提醒：主畫面 APP 模式下無法直接列印，請改在 Safari 瀏覽器開啟網頁即可匯出 PDF。');
            return;
        }
        const dayChecks = currentTrip.days
            .map((d, i) => `<label class="chip-check"><input type="checkbox" class="pdf-day-cb" value="${i}" checked><span>Day ${i + 1}</span></label>`)
            .join('');
        const tabs = [
            ['#tab-itinerary', '行程'],
            ['#tab-transport', '交通'],
            ['#tab-hotel', '住宿'],
            ['#tab-shopping', '購物'],
            ['#tab-budget', '記帳'],
            ['#tab-todo', '待辦']
        ];
        const tabChecks = tabs
            .map(([sel, name]) => `<label class="chip-check"><input type="checkbox" class="pdf-tab-cb" value="${sel}" checked><span>${name}</span></label>`)
            .join('');

        openModal(`
            <div class="modal-title"><span>🖨️ 列印 / 匯出 PDF</span><span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span></div>
            <div class="form-group">
                <label class="form-label">選擇要匯出的天數</label>
                <div class="chip-check-list">${dayChecks}</div>
            </div>
            <div class="form-group">
                <label class="form-label">選擇要匯出的分頁</label>
                <div class="chip-check-list">${tabChecks}</div>
            </div>
            <div class="modal-btn-row">
                <button class="modal-btn" id="m-cancel">取消</button>
                <button class="modal-btn primary" id="m-print">開始列印 PDF</button>
            </div>
        `);

        $('m-close').onclick = closeModal;
        $('m-cancel').onclick = closeModal;
        $('m-print').onclick = () => {
            const selDays = Array.from(document.querySelectorAll('.pdf-day-cb:checked')).map((c) => parseInt(c.value, 10));
            const selTabs = Array.from(document.querySelectorAll('.pdf-tab-cb:checked')).map((c) => c.value);
            closeModal();

            let css = '@media print { .day-card { display:none !important; } .tab-content { display:none !important; } ';
            selDays.forEach((d) => { css += `.day-card[data-day-idx="${d}"] { display:block !important; } `; });
            selTabs.forEach((t) => { css += `${t} { display:block !important; } `; });
            css += '}';

            let st = $('print-filter-style');
            if (!st) {
                st = document.createElement('style');
                st.id = 'print-filter-style';
                document.head.appendChild(st);
            }
            st.textContent = css;

            window.print();
            setTimeout(() => { if (st) st.remove(); }, 1000);
        };
    }

    // ---------------------------------------------------------------------
    // 📥 MOZE CSV 匯入彈窗
    // ---------------------------------------------------------------------
    async function handleMozeFileSelected(file) {
        if (!file || !currentTrip) return;
        try {
            const buf = await file.arrayBuffer();
            const items = S.parseMozeBuffer(buf, currentTrip.meta.currency || 'JPY', allRatesToTWD);
            if (!items.length) {
                showToast('CSV 中找不到支出紀錄', true);
                return;
            }
            openMozeImportModal(items);
        } catch (err) {
            showToast(err.message || '解析 MOZE CSV 失敗', true);
        }
    }

    function openMozeImportModal(mozeItems) {
        const payers = currentTrip.budget.payers || ['本人'];
        let savedAccMap = {};
        try { savedAccMap = JSON.parse(localStorage.getItem('tripnote_moze_acc_map') || '{}'); } catch (e) {}

        const accMap = {};
        mozeItems.forEach((it) => {
            if (accMap[it.account]) return;
            const s = savedAccMap[it.account];
            accMap[it.account] = {
                payer: s && payers.includes(s.payer) ? s.payer : payers.find((p) => it.account.includes(p)) || payers[0],
                split: s ? s.split : '平分'
            };
        });

        const existingKeys = new Set(currentTrip.budget.items.map((x) => x.mozeKey).filter(Boolean));
        mozeItems.forEach((it) => {
            const m = accMap[it.account];
            it.payer = payers.includes(it.payerCol) ? it.payerCol : payers.find((p) => it.hint.includes(p)) || m.payer;
            it.split = /個人/.test(it.hint) ? '個人' : /平分|公費/.test(it.hint) ? '平分' : m.split;
            it.dup =
                existingKeys.has(it.key) ||
                currentTrip.budget.items.some(
                    (e) => e.amount === it.amt && e.currency === it.curr && Math.abs(e.ts - it.ts) < 36 * 3600 * 1000
                );
            it.checked = !it.dup && !it.unsupported;
        });

        const fmtDate = (ts) => {
            const d = new Date(ts);
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        };
        const minTs = Math.min(...mozeItems.map((i) => i.ts));
        const maxTs = Math.max(...mozeItems.map((i) => i.ts));

        const accRowsHtml = Object.keys(accMap)
            .map(
                (acc, idx) => `
                <div class="moze-line" style="margin-bottom:5px;">
                    <span style="flex:1; font-size:12px; font-weight:800; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${S.escHtml(acc)}</span>
                    <select class="moze-acc-payer" data-acc-idx="${idx}" style="border-radius:50px; padding:4px 8px; border:none; background:rgba(128,128,128,0.15); font-size:11.5px; font-weight:800;">
                        ${payers.map((p) => `<option value="${S.escHtml(p)}" ${p === accMap[acc].payer ? 'selected' : ''}>${S.escHtml(p)}</option>`).join('')}
                    </select>
                    <select class="moze-acc-split" data-acc-idx="${idx}" style="border-radius:50px; padding:4px 8px; border:none; background:rgba(128,128,128,0.15); font-size:11.5px; font-weight:800;">
                        <option value="平分" ${accMap[acc].split === '平分' ? 'selected' : ''}>平分</option>
                        <option value="個人" ${accMap[acc].split === '個人' ? 'selected' : ''}>個人</option>
                    </select>
                </div>`
            )
            .join('');

        openModal(`
            <div class="modal-title"><span>📥 匯入 MOZE 記帳</span><span class="material-icons-round" style="cursor:pointer;" id="m-close">close</span></div>
            <div style="display:flex; gap:6px; align-items:center; font-size:12px; font-weight:800; margin-bottom:8px;">
                日期 <input type="date" id="mz-from" value="${fmtDate(minTs)}" class="form-input" style="padding:5px 8px; font-size:12px;">
                ～ <input type="date" id="mz-to" value="${fmtDate(maxTs)}" class="form-input" style="padding:5px 8px; font-size:12px;">
            </div>
            <details open style="margin-bottom:8px;">
                <summary style="font-size:12px; font-weight:800; cursor:pointer; margin-bottom:6px;">帳戶對應（誰付的 / 分攤）</summary>
                ${accRowsHtml}
            </details>
            <div id="mz-list" style="max-height:38vh; overflow-y:auto; margin:8px 0;"></div>
            <div id="mz-summary" style="font-size:12px; font-weight:800;"></div>
            <div class="modal-btn-row">
                <button class="modal-btn" id="m-cancel">取消</button>
                <button class="modal-btn primary" id="mz-import">匯入勾選項目</button>
            </div>
        `);

        const passFilter = (it) => {
            const ds = fmtDate(it.ts);
            const f = $('mz-from').value;
            const t = $('mz-to').value;
            return (!f || ds >= f) && (!t || ds <= t);
        };

        const renderList = () => {
            const visible = mozeItems.map((it, idx) => ({ it, idx })).filter(({ it }) => passFilter(it));
            $('mz-list').innerHTML =
                visible
                    .map(({ it, idx }) => {
                        const d = new Date(it.ts);
                        return `
                            <div class="moze-row ${it.checked ? '' : 'off'}">
                                <div class="moze-line">
                                    <input type="checkbox" class="mz-cb" data-idx="${idx}" ${it.checked ? 'checked' : ''} ${it.unsupported ? 'disabled' : ''}>
                                    <span style="font-size:11px; color:var(--text-muted); font-weight:800;">${d.getMonth() + 1}/${d.getDate()}</span>
                                    <span style="flex:1; font-size:12.5px; font-weight:800; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${S.escHtml(it.name)}</span>
                                    <span style="font-size:12.5px; font-weight:800;">${S.escHtml(it.curr)} ${it.amt.toLocaleString('en-US')}</span>
                                </div>
                                <div class="moze-line" style="margin-top:5px; padding-left:22px; font-size:11px; font-weight:700; color:var(--text-muted);">
                                    <span>${S.escHtml(it.payer)} · ${S.escHtml(it.split)}</span>
                                    ${it.dup ? '<span class="moze-tag">疑重複</span>' : ''}
                                    ${it.note ? `<span class="moze-tag">${S.escHtml(it.note)}</span>` : ''}
                                </div>
                            </div>`;
                    })
                    .join('') || '<div style="text-align:center; padding:16px; color:var(--text-muted);">此區間無項目</div>';

            $('mz-list').querySelectorAll('.mz-cb').forEach((cb) => {
                cb.onchange = () => {
                    mozeItems[parseInt(cb.dataset.idx, 10)].checked = cb.checked;
                    renderList();
                };
            });
            const selCount = visible.filter(({ it }) => it.checked).length;
            $('mz-summary').textContent = `已選 ${selCount} 筆`;
        };

        $('m-close').onclick = closeModal;
        $('m-cancel').onclick = closeModal;
        $('mz-from').onchange = renderList;
        $('mz-to').onchange = renderList;

        const accKeys = Object.keys(accMap);
        document.querySelectorAll('.moze-acc-payer').forEach((sel) => {
            sel.onchange = () => {
                const acc = accKeys[parseInt(sel.dataset.accIdx, 10)];
                accMap[acc].payer = sel.value;
                savedAccMap[acc] = accMap[acc];
                try { localStorage.setItem('tripnote_moze_acc_map', JSON.stringify(savedAccMap)); } catch (e) {}
                mozeItems.forEach((it) => { if (it.account === acc) it.payer = sel.value; });
                renderList();
            };
        });
        document.querySelectorAll('.moze-acc-split').forEach((sel) => {
            sel.onchange = () => {
                const acc = accKeys[parseInt(sel.dataset.accIdx, 10)];
                accMap[acc].split = sel.value;
                savedAccMap[acc] = accMap[acc];
                try { localStorage.setItem('tripnote_moze_acc_map', JSON.stringify(savedAccMap)); } catch (e) {}
                mozeItems.forEach((it) => { if (it.account === acc) it.split = sel.value; });
                renderList();
            };
        });

        $('mz-import').onclick = () => {
            const chosen = mozeItems.filter((it) => passFilter(it) && it.checked && !it.unsupported);
            if (!chosen.length) {
                showToast('請至少勾選一筆項目', true);
                return;
            }
            chosen.forEach((it) => {
                currentTrip.budget.items.push(
                    S.createBudgetItem({
                        ts: it.ts,
                        name: it.name,
                        payer: it.payer,
                        split: it.split,
                        currency: it.curr,
                        amount: it.amt,
                        mozeKey: it.key
                    })
                );
            });
            renderBudgetTab();
            hydrateVisibleThumbnails();
            markDirty();
            closeModal();
            showToast(`✅ 已匯入 ${chosen.length} 筆 MOZE 支出`);
        };

        renderList();
    }

    // ---------------------------------------------------------------------
    // 🔐 可選隱私密碼解鎖（只有使用者自己有設密碼時才跳出）
    // ---------------------------------------------------------------------
    function switchTabWithPrivacyCheck(tabId) {
        if (
            tabId !== 'tab-itinerary' &&
            currentTrip &&
            currentTrip.meta.privacyPin &&
            !privacyUnlockedForTrip.has(currentTripId)
        ) {
            openModal(
                `
                <div style="text-align:center;">
                    <div style="width:52px;height:52px;border-radius:50%;background:rgba(128,128,128,0.12);display:flex;align-items:center;justify-content:center;margin:0 auto 10px;">
                        <span class="material-icons-round" style="font-size:26px;">lock</span>
                    </div>
                    <div style="font-size:17px;font-weight:800;margin-bottom:4px;">隱私保護</div>
                    <div style="font-size:12px;color:var(--text-muted);margin-bottom:14px;">此行程已設定分頁密碼，請輸入解鎖。</div>
                    <input id="pin-check-input" type="password" inputmode="numeric" class="form-input" style="text-align:center;font-size:18px;letter-spacing:4px;" placeholder="輸入密碼">
                    <div class="modal-btn-row">
                        <button class="modal-btn" id="m-cancel">返回</button>
                        <button class="modal-btn primary" id="pin-confirm">解鎖</button>
                    </div>
                </div>`,
                true
            );
            const inp = $('pin-check-input');
            setTimeout(() => inp.focus(), 50);
            const verify = () => {
                if (inp.value.trim() === currentTrip.meta.privacyPin) {
                    privacyUnlockedForTrip.add(currentTripId);
                    closeModal();
                    switchTabUI(tabId);
                } else {
                    inp.value = '';
                    inp.placeholder = '密碼錯誤';
                    inp.classList.add('shake-err');
                    setTimeout(() => inp.classList.remove('shake-err'), 400);
                }
            };
            $('m-cancel').onclick = closeModal;
            $('pin-confirm').onclick = verify;
            inp.onkeypress = (e) => { if (e.key === 'Enter') verify(); };
            return;
        }
        switchTabUI(tabId);
    }

    function switchTabUI(tabId) {
        activeTab = tabId;
        document.querySelectorAll('#trip-tabs-root .tab-content').forEach((el) => {
            el.classList.toggle('active', el.id === tabId);
        });
        document.querySelectorAll('#bottom-nav .nav-item').forEach((el) => {
            el.classList.toggle('active', el.dataset.tab === tabId);
        });
        window.scrollTo(0, 0);
        if (tabId === 'tab-budget') renderBudgetSummary();
        hydrateVisibleThumbnails();
    }

    // =====================================================================
    // 🎛️ 事件委派與按鈕綁定
    // =====================================================================
    function bindGlobalButtons() {
        // 登入頁按鈕
        const copyUrlBtn = $('btn-copy-current-url');
        if (copyUrlBtn) {
            copyUrlBtn.onclick = () => copyText(window.location.href);
        }
        $('btn-google-login').onclick = async () => {
            if (isInAppBrowser()) {
                showToast('請點右上角改用 Safari / Chrome 開啟後再登入 Google', true);
                return;
            }
            if (!B.isFirebaseConfigured()) {
                showToast('請先依 SETUP_GUIDE.md 設定免費 Firebase，或先點下方「本機體驗」', true);
                return;
            }
            try {
                await B.signInWithGoogle();
            } catch (err) {
                showToast('Google 登入失敗：' + (err.message || err.code), true);
            }
        };
        $('btn-demo-login').onclick = async () => {
            await B.enterDemoMode();
            showToast('🧪 已進入本機免費體驗模式');
        };

        // 大廳按鈕
        $('btn-lobby-dark').onclick = toggleDarkMode;
        $('btn-lobby-signout').onclick = async () => {
            if (confirm('確定要登出嗎？')) {
                await B.signOut();
                showToast('已登出');
            }
        };
        $('btn-lobby-import').onclick = () => {
            const inp = $('hidden-backup-input');
            inp.value = '';
            inp.click();
        };
        $('btn-create-trip').onclick = openCreateTripModal;
        $('btn-create-sample').onclick = handleCreateSampleTrip;
        $('btn-delete-account').onclick = openDeleteAccountModal;

        // 匯入備份檔（支援新版 JSON 與舊版 2026-japan-app 備份檔！）
        $('hidden-backup-input').onchange = (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async (ev) => {
                try {
                    const imported = S.importFromBackupJson(ev.target.result, currentUser);
                    const id = await B.createTrip(currentUser, imported);
                    showToast('✅ 備份檔匯入成功！');
                    await openTrip(id, 'owner');
                } catch (err) {
                    showToast('匯入失敗：' + (err.message || '格式不正確'), true);
                }
            };
            reader.readAsText(file);
        };

        // 公開分享頁 CTA
        $('btn-public-make-own').onclick = () => {
            cleanUrlParams();
            window.location.reload();
        };

        // 行程控制列與電腦左側邊欄返回按鈕
        const backToLobby = async () => {
            if (isEditMode) {
                await persistNow(false);
                await B.releaseLock(currentTripId);
            }
            openLobby();
        };
        $('btn-back-lobby').onclick = backToLobby;
        const sidebarBack = $('btn-sidebar-back-lobby');
        if (sidebarBack) sidebarBack.onclick = backToLobby;

        const btnSingle = $('btn-mode-single');
        const btnKanban = $('btn-mode-kanban');
        if (btnSingle) btnSingle.onclick = () => applyDesktopItineraryMode('single');
        if (btnKanban) btnKanban.onclick = () => applyDesktopItineraryMode('kanban');
        $('btn-toggle-edit').onclick = toggleEditMode;
        $('btn-manual-save').onclick = () => persistNow(true);
        $('btn-undo').onclick = undoAction;
        $('btn-redo').onclick = redoAction;
        $('btn-toggle-more').onclick = () => {
            const bar = $('more-options-bar');
            const icon = $('more-options-icon');
            const hidden = bar.classList.toggle('hidden');
            icon.textContent = hidden ? 'more_vert' : 'expand_less';
            adjustStickyDayTabs();
        };
        $('btn-open-share').onclick = openShareModal;
        const searchBtn = $('btn-open-search');
        if (searchBtn) searchBtn.onclick = openSearchModal;
        $('btn-open-settings').onclick = openTripSettingsModal;
        $('btn-trip-dark').onclick = toggleDarkMode;
        $('btn-export-pdf').onclick = openPdfExportModal;
        $('btn-export-json').onclick = () => {
            if (!currentTrip) return;
            const blob = new Blob([JSON.stringify(currentTrip, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${(currentTrip.meta.title || 'trip').replace(/[\\/:*?"<>|]/g, '_')}_備份.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            showToast('📥 已下載 JSON 備份檔');
        };

        // 切換外幣（質感彈窗取代原生 prompt）
        $('exchange-rate-display').onclick = () => {
            if (!isEditMode || isPublicView) return;
            openPromptModal({
                title: '💱 切換主要外幣',
                label: '請輸入 3 碼國際幣別代碼',
                placeholder: '例如 JPY、KRW、USD、EUR、THB',
                defaultValue: currentTrip.meta.currency || 'JPY',
                confirmText: '套用幣別',
                onConfirm: (curr) => {
                    if (curr && curr.trim().length === 3) {
                        currentTrip.meta.currency = curr.trim().toUpperCase();
                        updateExchangeRateDisplay();
                        renderBudgetTab();
                        markDirty();
                        showToast(`已切換主要外幣為 ${currentTrip.meta.currency}`);
                    } else if (curr) {
                        showToast('請輸入 3 碼外幣代碼（如 JPY）', true);
                    }
                }
            });
        };

        // Hero 標題與副標題編輯
        $('hero-title').addEventListener('blur', () => {
            if (!isEditMode || !currentTrip) return;
            currentTrip.meta.title = $('hero-title').textContent.trim() || '我的旅遊行程';
            markDirty();
        });
        $('hero-subtitle').addEventListener('blur', () => {
            if (!isEditMode || !currentTrip) return;
            currentTrip.meta.subtitle = $('hero-subtitle').textContent.trim();
            markDirty();
        });

        // 底部導覽列
        document.querySelectorAll('#bottom-nav .nav-item').forEach((nav) => {
            nav.onclick = () => switchTabWithPrivacyCheck(nav.dataset.tab);
        });

        // 各分頁新增按鈕
        $('btn-add-day').onclick = () => {
            if (!isEditMode) return;
            const num = currentTrip.days.length + 1;
            currentTrip.days.push(S.createEmptyDay(num));
            activeDayIndex = currentTrip.days.length - 1;
            renderItineraryTab();
            initSortables();
            markDirty();
        };
        $('btn-add-transport').onclick = () => {
            if (!isEditMode) return;
            currentTrip.transport.push(S.createTransportItem());
            renderTransportTab();
            markDirty();
        };
        $('btn-add-hotel').onclick = () => {
            if (!isEditMode) return;
            currentTrip.hotels.push(S.createHotelItem());
            renderHotelTab();
            markDirty();
        };
        $('btn-add-shopping').onclick = () => {
            if (!isEditMode) return;
            currentTrip.shopping.push(S.createSimpleListItem('sh', '輸入採買品項'));
            renderShoppingTab();
            initSortables();
            markDirty();
        };
        $('btn-add-payer').onclick = () => {
            if (!isEditMode) return;
            openPromptModal({
                title: '👤 新增付款人',
                label: '輸入旅伴暱稱或姓名',
                placeholder: '例如：小明',
                confirmText: '新增',
                onConfirm: (name) => {
                    if (name && name.trim()) {
                        const n = name.trim();
                        if (!currentTrip.budget.payers.includes(n)) {
                            currentTrip.budget.payers.push(n);
                            renderBudgetTab();
                            markDirty();
                        } else showToast('此付款人已存在', true);
                    }
                }
            });
        };
        $('btn-add-budget').onclick = () => {
            if (!isEditMode) return;
            currentTrip.budget.items.unshift(
                S.createBudgetItem({
                    payer: currentTrip.budget.payers[0] || '本人',
                    currency: currentTrip.meta.currency || 'JPY',
                    split: '平分'
                })
            );
            renderBudgetTab();
            markDirty();
        };
        $('btn-import-moze').onclick = () => {
            if (!isEditMode) return;
            const inp = $('hidden-moze-input');
            inp.value = '';
            inp.click();
        };
        $('hidden-moze-input').onchange = (e) => {
            if (e.target.files && e.target.files[0]) handleMozeFileSelected(e.target.files[0]);
        };
        $('hidden-image-input').onchange = (e) => {
            if (e.target.files && e.target.files.length) handleImageFilesSelected(Array.from(e.target.files));
        };
        $('btn-add-booking').onclick = () => {
            if (!isEditMode) return;
            currentTrip.todo.bookings.push(S.createSimpleListItem('bk', '輸入預訂項目'));
            renderTodoTab();
            initSortables();
            markDirty();
        };
        $('todo-person-select').onchange = (e) => {
            activeTodoPerson = e.target.value;
            try { localStorage.setItem(`tripnote_todo_person_${currentTripId}`, activeTodoPerson); } catch (err) {}
            renderTodoTab();
            if (isEditMode) initSortables();
        };
        $('btn-add-todo-person').onclick = () => {
            if (!isEditMode) return;
            openPromptModal({
                title: '🧳 拷貝建立新人員準備清單',
                label: '請輸入新人員名稱',
                placeholder: '例如：小美',
                hint: '會自動複製目前顯示的清單分類作為範本，並重置勾選狀態。',
                confirmText: '建立清單',
                onConfirm: (name) => {
                    if (!name || !name.trim()) return;
                    const n = name.trim();
                    if (currentTrip.todo.people.some((p) => p.name === n)) {
                        showToast('此人員名稱已存在', true);
                        return;
                    }
                    const source = currentTrip.todo.people.find((p) => p.name === activeTodoPerson) || currentTrip.todo.people[0];
                    const copy = JSON.parse(JSON.stringify(source));
                    copy.name = n;
                    copy.categories.forEach((c) => {
                        c.id = S.genId('cat');
                        c.items.forEach((it) => { it.id = S.genId('td'); it.completed = false; });
                    });
                    currentTrip.todo.people.push(copy);
                    activeTodoPerson = n;
                    renderTodoTab();
                    initSortables();
                    markDirty();
                }
            });
        };
        $('btn-del-todo-person').onclick = () => {
            if (!isEditMode) return;
            if (currentTrip.todo.people.length <= 1) {
                showToast('至少需保留一份清單', true);
                return;
            }
            if (!confirm(`確定要刪除「${activeTodoPerson}」的準備清單嗎？`)) return;
            currentTrip.todo.people = currentTrip.todo.people.filter((p) => p.name !== activeTodoPerson);
            activeTodoPerson = currentTrip.todo.people[0].name;
            renderTodoTab();
            initSortables();
            markDirty();
        };
        $('btn-add-todo-category').onclick = () => {
            if (!isEditMode) return;
            const person = currentTrip.todo.people.find((p) => p.name === activeTodoPerson);
            if (!person) return;
            person.categories.push({ id: S.genId('cat'), name: '新分類名稱', items: [] });
            renderTodoTab();
            initSortables();
            markDirty();
        };

        // 行程內容區統一事件委派（Click / Focusout / Change）
        const root = $('trip-tabs-root');
        root.addEventListener('click', handleTripClick);
        root.addEventListener('focusout', handleTripFocusOut);
        root.addEventListener('change', handleTripChange);
    }

    function handleTripClick(e) {
        const target = e.target.closest('[data-action]');
        if (!target || !currentTrip) return;
        const action = target.dataset.action;
        const path = target.dataset.path;

        // 唯讀也允許的操作：開連結、看相簿、導航、收合子地點、打勾（非公開連結）
        if (action === 'open-link') {
            e.stopPropagation();
            openExternalUrl(target.dataset.url);
            return;
        }
        if (action === 'open-album') {
            e.stopPropagation();
            openPhotoAlbum(path);
            return;
        }
        if (action === 'nav-item') {
            e.stopPropagation();
            const ref = resolveEntityByPath(path);
            if (ref) openExternalUrl(buildItemGoogleMapsUrl(ref.dIdx, ref.iIdx));
            return;
        }
        if (action === 'nav-sub') {
            e.stopPropagation();
            const ref = resolveEntityByPath(path);
            if (ref) {
                const mapLink = findAttachedMapsLink(ref.obj.links);
                if (mapLink) openExternalUrl(mapLink);
                else if (ref.obj.title) {
                    const q = cleanPlaceNameForMaps(ref.obj.title) || ref.obj.title;
                    openExternalUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`);
                }
            }
            return;
        }
        if (action === 'nav-hotel') {
            e.stopPropagation();
            const ref = resolveEntityByPath(path);
            if (ref) {
                const mapLink = findAttachedMapsLink(ref.obj.links);
                if (mapLink) openExternalUrl(mapLink);
                else if (ref.obj.name) {
                    const q = cleanPlaceNameForMaps(ref.obj.name) || ref.obj.name;
                    openExternalUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`);
                }
            }
            return;
        }
        if (action === 'toggle-subs') {
            e.stopPropagation();
            const ref = resolveEntityByPath(path);
            if (ref) {
                ref.obj.subsCollapsed = !ref.obj.subsCollapsed;
                renderItineraryTab();
                if (isEditMode) initSortables();
                hydrateVisibleThumbnails();
                if (isEditMode) markDirty();
            }
            return;
        }
        if (action === 'toggle-check') {
            e.stopPropagation();
            if (isPublicView) return;
            const ref = resolveEntityByPath(path);
            if (ref && ref.obj) {
                const nextVal = !isItemChecked(ref.obj);
                ref.obj.completed = nextVal;
                if (ref.obj.id) currentChecks[ref.obj.id] = nextVal;
                const row = target.closest('.sub-item, .timeline-item');
                if (row) row.classList.toggle('completed', nextVal);
                syncDecoupledCheckbox(ref.obj.id, nextVal);
            }
            return;
        }

        // 以下需編輯模式
        if (!isEditMode) return;
        e.stopPropagation();

        if (action === 'add-item') {
            const dIdx = parseInt(target.dataset.dayIdx, 10);
            const items = currentTrip.days[dIdx].items;
            let start = '10:00';
            if (items.length > 0) {
                const sch = S.computeDaySchedule(items);
                start = sch[sch.length - 1].expectedTime;
            }
            items.push(S.createItineraryItem({ startTime: start }));
            renderItineraryTab();
            initSortables();
            hydrateVisibleThumbnails();
            markDirty();
        } else if (action === 'del-item') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除此行程項目嗎？')) {
                (ref.obj.imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id));
                (ref.obj.subs || []).forEach((s) => (s.imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id)));
                ref.day.items.splice(ref.iIdx, 1);
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'move-item') {
            const ref = resolveEntityByPath(path);
            if (ref) openMoveItemModal(ref.dIdx, ref.iIdx);
        } else if (action === 'add-sub') {
            const ref = resolveEntityByPath(path);
            if (ref) {
                ref.obj.subs.push(S.createSubItem());
                ref.obj.subsCollapsed = false;
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'del-sub') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除此子地點嗎？')) {
                (ref.obj.imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id));
                ref.item.subs.splice(ref.sIdx, 1);
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'move-sub') {
            const ref = resolveEntityByPath(path);
            if (ref) openMoveSubModal(ref.dIdx, ref.iIdx, ref.sIdx);
        } else if (action === 'cycle-transport') {
            const ref = resolveEntityByPath(path);
            if (ref) {
                const idx = S.TRANSPORT_MODES.indexOf(ref.obj.transportMode);
                ref.obj.transportMode = S.TRANSPORT_MODES[(idx + 1) % S.TRANSPORT_MODES.length];
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'clear-close-time') {
            const ref = resolveEntityByPath(path);
            if (ref) {
                ref.obj.closeStart = '';
                ref.obj.closeEnd = '';
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'move-day') {
            const dIdx = parseInt(target.dataset.dayIdx, 10);
            const dir = parseInt(target.dataset.dir, 10);
            const tgt = dIdx + dir;
            if (tgt >= 0 && tgt < currentTrip.days.length) {
                const arr = currentTrip.days;
                [arr[dIdx], arr[tgt]] = [arr[tgt], arr[dIdx]];
                arr.forEach((d, idx) => {
                    d.title = d.title.replace(/Day\s*\d+/i, `Day ${idx + 1}`);
                });
                activeDayIndex = tgt;
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'del-day') {
            const dIdx = parseInt(target.dataset.dayIdx, 10);
            if (currentTrip.days.length <= 1) {
                showToast('至少需保留一天行程', true);
                return;
            }
            if (confirm('確定刪除這一天所有行程嗎？')) {
                currentTrip.days.splice(dIdx, 1);
                activeDayIndex = Math.max(0, Math.min(activeDayIndex, currentTrip.days.length - 1));
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'edit-split') {
            openBudgetSplitModal(parseInt(target.dataset.idx, 10));
        } else if (action === 'add-link') {
            const ref = resolveEntityByPath(path);
            openPromptModal({
                title: '🔗 新增參考連結',
                label: '請貼上網址（支援 Google 地圖、訂房網、食記）',
                placeholder: 'https://...',
                defaultValue: 'https://',
                hint: '💡 若貼上 Google Maps 網址，點擊「導航」時會優先直接打開這個精準地點！',
                confirmText: '加入連結',
                onConfirm: (url) => {
                    if (url && S.isSafeUrl(url)) {
                        ref.obj.links.push(url.trim());
                        renderFullTrip();
                        markDirty();
                    } else if (url && url.trim() !== 'https://') {
                        showToast('請輸入有效的 http/https 網址', true);
                    }
                }
            });
        } else if (action === 'del-link') {
            const ref = resolveEntityByPath(path);
            const li = parseInt(target.dataset.linkIdx, 10);
            if (ref && confirm('確定移除此連結？')) {
                ref.obj.links.splice(li, 1);
                renderFullTrip();
                markDirty();
            }
        } else if (action === 'upload-img') {
            triggerImageUpload(path);
        } else if (action === 'del-transport') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除此交通項目？')) {
                (ref.obj.imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id));
                currentTrip.transport.splice(ref.idx, 1);
                renderTransportTab();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'del-hotel') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除此住宿區塊？')) {
                (ref.obj.imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id));
                currentTrip.hotels.splice(ref.idx, 1);
                renderHotelTab();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'del-shopping') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除此採買項目？')) {
                (ref.obj.imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id));
                currentTrip.shopping.splice(ref.idx, 1);
                renderShoppingTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'del-payer') {
            const idx = parseInt(target.dataset.idx, 10);
            const name = currentTrip.budget.payers[idx];
            if (currentTrip.budget.payers.length <= 1) {
                showToast('至少需保留一位付款人', true);
                return;
            }
            const usedCount = (currentTrip.budget.items || []).filter(
                (r) => r.payer === name || (Array.isArray(r.splitMembers) && r.splitMembers.includes(name))
            ).length;
            if (usedCount > 0) {
                showToast(`「${name}」仍有 ${usedCount} 筆記帳或分攤紀錄，請先更改該筆記帳的付款／分攤人再刪除`, true);
                return;
            }
            if (confirm(`確定刪除付款人「${name}」嗎？`)) {
                currentTrip.budget.payers.splice(idx, 1);
                renderBudgetTab();
                markDirty();
            }
        } else if (action === 'del-budget') {
            const idx = parseInt(target.dataset.idx, 10);
            if (confirm('確定刪除此筆記帳？')) {
                (currentTrip.budget.items[idx].imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id));
                currentTrip.budget.items.splice(idx, 1);
                renderBudgetTab();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'del-booking') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除此預訂項目？')) {
                (ref.obj.imageIds || []).forEach((id) => B.deleteTripImage(currentTripId, id));
                currentTrip.todo.bookings.splice(ref.idx, 1);
                renderTodoTab();
                initSortables();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (action === 'add-todo-item') {
            const ref = resolveEntityByPath(path);
            if (ref) {
                ref.obj.items.unshift({ id: S.genId('td'), completed: false, title: '輸入準備項目', luggage: '背包' });
                renderTodoTab();
                initSortables();
                markDirty();
            }
        } else if (action === 'del-todo-cat') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除整個分類與其下項目？')) {
                ref.person.categories.splice(ref.cIdx, 1);
                renderTodoTab();
                initSortables();
                markDirty();
            }
        } else if (action === 'del-todo-item') {
            const ref = resolveEntityByPath(path);
            if (ref && confirm('確定刪除此項目？')) {
                ref.cat.items.splice(ref.tIdx, 1);
                renderTodoTab();
                initSortables();
                markDirty();
            }
        }
    }

    function handleTripFocusOut(e) {
        if (!isEditMode || !currentTrip) return;
        const el = e.target;
        const path = el.dataset && el.dataset.path;
        const field = el.dataset && el.dataset.field;
        if (!path || !field) return;

        const ref = resolveEntityByPath(path);
        if (!ref) return;

        if (el.isContentEditable) {
            const val = el.innerText.trim();
            if (field === 'startTime') {
                S.updateItemStartTimeKeepingDownstream(ref.day.items, ref.iIdx, val);
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
            } else if (field === 'durationMins') {
                ref.obj.durationMins = S.parseMins(val);
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
            } else if (field === 'travelMins') {
                ref.obj.travelMins = S.parseMins(val);
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
            } else if (field === 'gapMins') {
                ref.obj.gapMins = S.parseSignedMins(val);
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
            } else if (field === 'title' && path.startsWith('day:') && path.split(':').length === 2) {
                ref.obj.title = val || `Day ${ref.dIdx + 1}`;
                renderItineraryTab();
                initSortables();
                hydrateVisibleThumbnails();
            } else {
                ref.obj[field] = el.innerText.replace(/\r\n/g, '\n').trim();
                if (field === 'note') el.classList.toggle('note-empty', !ref.obj.note);
            }
            markDirty();
        }
        setTimeout(applyPendingRemoteIfAny, 150);
    }

    function handleTripChange(e) {
        if (!isEditMode || !currentTrip) return;
        const el = e.target;
        const path = el.dataset && el.dataset.path;
        const field = el.dataset && el.dataset.field;
        if (!path || !field) return;
        const ref = resolveEntityByPath(path);
        if (!ref) return;

        if (field === 'startTimePicker') {
            S.updateItemStartTimeKeepingDownstream(ref.day.items, ref.iIdx, el.value);
            renderItineraryTab();
            initSortables();
            hydrateVisibleThumbnails();
            markDirty();
        } else if (field === 'closeStart' || field === 'closeEnd') {
            ref.obj[field] = el.value || '';
            renderItineraryTab();
            initSortables();
            hydrateVisibleThumbnails();
            markDirty();
        } else if (field === 'date') {
            ref.obj.date = el.value || '';
            renderTransportTab();
            hydrateVisibleThumbnails();
            markDirty();
        } else if (field === 'ts') {
            const dt = new Date(el.value);
            if (!isNaN(dt.getTime())) {
                ref.obj.ts = dt.getTime();
                renderBudgetTab();
                hydrateVisibleThumbnails();
                markDirty();
            }
        } else if (field === 'amount') {
            const num = parseFloat(el.value.replace(/,/g, '')) || 0;
            ref.obj.amount = num;
            el.value = num.toLocaleString('en-US');
            renderBudgetSummary();
            markDirty();
        } else if (field === 'name' || field === 'payer' || field === 'split' || field === 'currency') {
            ref.obj[field] = el.value;
            if (field !== 'name') renderBudgetSummary();
            markDirty();
        } else if (field === 'luggage') {
            ref.obj.luggage = el.value;
            markDirty();
        }
        setTimeout(applyPendingRemoteIfAny, 150);
    }

    // =====================================================================
    // 🍎 iOS Safari Material Icons 連字相容性補強（延續原版巧思）
    // =====================================================================
    function initMaterialIconsPolyfill() {
        fetch('https://cdn.jsdelivr.net/gh/google/material-design-icons@master/font/MaterialIconsRound-Regular.codepoints')
            .then((r) => r.text())
            .then((text) => {
                const map = {};
                text.trim().split('\n').forEach((line) => {
                    const parts = line.trim().split(' ');
                    if (parts.length === 2) map[parts[0]] = String.fromCodePoint(parseInt(parts[1], 16));
                });
                const applyEl = (el) => {
                    if (!el || !el.classList || !el.classList.contains('material-icons-round')) return;
                    const name = el.textContent.trim();
                    if (map[name]) el.textContent = map[name];
                };
                const apply = (root) => {
                    root.querySelectorAll('.material-icons-round').forEach(applyEl);
                };
                apply(document);
                new MutationObserver((muts) => {
                    muts.forEach((m) => {
                        if (m.type === 'characterData' && m.target && m.target.parentElement) {
                            applyEl(m.target.parentElement);
                            return;
                        }
                        m.addedNodes.forEach((node) => {
                            if (node.nodeType === 1) {
                                applyEl(node);
                                apply(node);
                            }
                        });
                    });
                }).observe(document.body, { childList: true, subtree: true, characterData: true });
            })
            .catch(() => {});
    }

    function adjustStickyDayTabs() {
        const ctrl = $('global-controls');
        const tabs = $('day-tabs-container');
        if (ctrl && tabs) {
            const rect = ctrl.getBoundingClientRect();
            tabs.style.top = Math.max(0, Math.round(rect.bottom)) + 'px';
        }
    }
    window.addEventListener('resize', adjustStickyDayTabs);
    window.addEventListener('scroll', adjustStickyDayTabs, { passive: true });

    // 🛡️ 未存檔離開保護 (beforeunload / pagehide) ＋ 輸入中狀態追蹤
    document.addEventListener('input', (e) => {
        if (isEditMode && e.target && (e.target.isContentEditable || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
            hasPendingLocalSave = true;
        }
    });

    window.addEventListener('beforeunload', (e) => {
        if (isEditMode && hasPendingLocalSave && currentTrip && !isPublicView) {
            // 若游標還在 contenteditable 內，強制先 blur 寫入 currentTrip 再送出存檔
            if (document.activeElement && document.activeElement.isContentEditable) {
                try { document.activeElement.blur(); } catch (err) {}
            }
            persistNow(false);
            e.preventDefault();
            e.returnValue = '';
        }
    });

    window.addEventListener('pagehide', () => {
        if (isEditMode && hasPendingLocalSave && currentTrip && !isPublicView) {
            if (document.activeElement && document.activeElement.isContentEditable) {
                try { document.activeElement.blur(); } catch (err) {}
            }
            persistNow(false);
        }
    });

    window.addEventListener('DOMContentLoaded', () => {
        boot();
        initMaterialIconsPolyfill();
    });
})();
