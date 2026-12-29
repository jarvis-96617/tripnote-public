// =========================================================================
// ☁️ 統一後端層（正式公開加固版）：
// - Google 登入 (Firebase Auth) + Google Drive (drive.file) 免費零流量存圖
// - 嚴格安全隔離 + 7 天過期可作廢邀請 + 孤兒資料自動清理
// - 單格原子更新 (updateTripField) 杜絕唯讀打勾覆蓋他人編輯
// - 真離線快取支援（搭飛機/無訊號照常看行程）+ 閒置省連線數
// - 一鍵刪除帳號與全部雲端資料
// =========================================================================

window.TripBackend = (function () {
    const cfg = window.APP_CONFIG || {};
    const fbCfg = cfg.firebaseConfig || {};
    const IMG_MAX_W = cfg.IMAGE_MAX_WIDTH || 1200;
    const IMG_QUALITY = cfg.IMAGE_QUALITY || 0.78;
    const MAX_TRIPS = cfg.MAX_TRIPS_PER_USER || 15;
    const INVITE_DAYS = cfg.INVITE_EXPIRE_DAYS || 7;
    const LOCK_TIMEOUT_MS = 180000;
    const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
    const DRIVE_FOLDER_NAME = 'TripNote Photos';

    let auth = null;
    let db = null;
    let mode = 'demo'; // 'firebase' | 'demo'
    let currentUser = null;
    let authCallback = null;
    let driveAccessToken = '';
    let driveTokenExpiresAt = 0;
    let cachedDriveFolderId = '';

    // 還原同分頁內尚未過期的 Drive Access Token
    try {
        const savedTok = sessionStorage.getItem('tn_drive_tok');
        const savedExp = parseInt(sessionStorage.getItem('tn_drive_exp') || '0', 10);
        if (savedTok && Date.now() < savedExp) {
            driveAccessToken = savedTok;
            driveTokenExpiresAt = savedExp;
        }
    } catch (e) {}

    let myDeviceId = '';
    try {
        myDeviceId = localStorage.getItem('tripnote_device_id');
        if (!myDeviceId) {
            myDeviceId = 'dev_' + Math.random().toString(36).slice(2, 10);
            localStorage.setItem('tripnote_device_id', myDeviceId);
        }
    } catch (e) {
        myDeviceId = 'dev_' + Math.random().toString(36).slice(2, 10);
    }

    function isFirebaseConfigured() {
        return !!(
            fbCfg &&
            fbCfg.apiKey &&
            fbCfg.projectId &&
            fbCfg.databaseURL &&
            !String(fbCfg.apiKey).includes('YOUR_') &&
            !String(fbCfg.projectId).includes('YOUR_')
        );
    }

    function getMode() { return mode; }
    function getDeviceId() { return myDeviceId; }
    function getCurrentUser() { return currentUser; }
    function isOffline() { return typeof navigator !== 'undefined' && navigator.onLine === false; }

    function saveDriveToken(token) {
        if (!token) return;
        driveAccessToken = token;
        driveTokenExpiresAt = Date.now() + 50 * 60 * 1000; // 安全保留 50 分鐘
        try {
            sessionStorage.setItem('tn_drive_tok', driveAccessToken);
            sessionStorage.setItem('tn_drive_exp', String(driveTokenExpiresAt));
        } catch (e) {}
    }

    function clearDriveToken() {
        driveAccessToken = '';
        driveTokenExpiresAt = 0;
        cachedDriveFolderId = '';
        try {
            sessionStorage.removeItem('tn_drive_tok');
            sessionStorage.removeItem('tn_drive_exp');
        } catch (e) {}
    }

    // 🎯 漸進式授權：預設僅要求基本登入（不彈 Google 未驗證警告），真正上傳照片時才請求 drive.file！
    function buildGoogleProvider(includeDrive = false) {
        const provider = new firebase.auth.GoogleAuthProvider();
        if (includeDrive) {
            provider.addScope(DRIVE_SCOPE);
        }
        provider.setCustomParameters({ prompt: 'select_account' });
        return provider;
    }

    // =====================================================================
    // 🔐 初始化、認證與離線自動回退
    // =====================================================================
    function init(onAuthChanged) {
        authCallback = onAuthChanged;

        if (isFirebaseConfigured() && typeof firebase !== 'undefined') {
            try {
                if (!firebase.apps.length) {
                    firebase.initializeApp(fbCfg);
                }
                auth = firebase.auth();
                db = firebase.database();
                mode = 'firebase';

                // 捕捉 Redirect 登入回傳的 Google Drive OAuth Token
                auth.getRedirectResult()
                    .then((res) => {
                        if (res && res.credential && res.credential.accessToken) {
                            saveDriveToken(res.credential.accessToken);
                        }
                    })
                    .catch((err) => console.warn('Google Redirect 登入提示：', err));

                let authResolved = false;
                auth.onAuthStateChanged(async (user) => {
                    authResolved = true;
                    if (user) {
                        currentUser = {
                            uid: user.uid,
                            displayName: user.displayName || '旅人',
                            email: user.email || '',
                            photoURL: user.photoURL || '',
                            isDemo: false
                        };
                        try { await localforage.setItem('tn_last_user', currentUser); } catch (e) {}
                    } else if (isOffline()) {
                        // 搭飛機 / 完全沒訊號時，回退上次已登入的快取使用者讓旅人看行程
                        const cachedUser = await localforage.getItem('tn_last_user').catch(() => null);
                        currentUser = cachedUser ? Object.assign({}, cachedUser, { isOfflineFallback: true }) : null;
                    } else {
                        currentUser = null;
                    }
                    if (authCallback) authCallback(currentUser);
                });

                // 若離線且 Firebase Auth 超過 2.5 秒無回應，立刻啟用本機快取使用者
                setTimeout(async () => {
                    if (!authResolved && isOffline()) {
                        const cachedUser = await localforage.getItem('tn_last_user').catch(() => null);
                        if (cachedUser) {
                            currentUser = Object.assign({}, cachedUser, { isOfflineFallback: true });
                            if (authCallback) authCallback(currentUser);
                        }
                    }
                }, 2500);
                return;
            } catch (e) {
                console.error('Firebase 初始化失敗：', e);
            }
        }

        mode = 'demo';
        try {
            currentUser = localStorage.getItem('tripnote_demo_signed_in') === '1' ? makeDemoUser() : null;
        } catch (e) {
            currentUser = null;
        }
        setTimeout(() => { if (authCallback) authCallback(currentUser); }, 0);
    }

    function makeDemoUser() {
        return {
            uid: 'demo_user',
            displayName: '體驗旅人 (本機)',
            email: 'demo@local.device',
            photoURL: '',
            isDemo: true
        };
    }

    async function signInWithGoogle() {
        if (mode !== 'firebase' || !auth) throw new Error('FIREBASE_NOT_CONFIGURED');
        // 首次登入不附帶 Drive 權限 → 零警告畫面；且優先用 Popup 徹底解決 iOS 跨網域 Redirect 鬼打牆！
        const provider = buildGoogleProvider(false);
        try {
            await auth.signInWithPopup(provider);
        } catch (err) {
            if (err.code === 'auth/popup-blocked' || err.code === 'auth/operation-not-supported-in-this-environment') {
                await auth.signInWithRedirect(provider);
            } else {
                throw err;
            }
        }
    }

    async function ensureDriveToken() {
        if (driveAccessToken && Date.now() < driveTokenExpiresAt) {
            return driveAccessToken;
        }
        if (mode !== 'firebase' || !auth || !auth.currentUser) {
            throw new Error('請先登入 Google 帳號才能上傳照片至 Google 雲端硬碟。');
        }
        const provider = buildGoogleProvider(true);
        if (currentUser && currentUser.email) {
            provider.setCustomParameters({ login_hint: currentUser.email });
        }
        try {
            const res = await auth.currentUser.reauthenticateWithPopup(provider);
            if (res && res.credential && res.credential.accessToken) {
                saveDriveToken(res.credential.accessToken);
                return driveAccessToken;
            }
        } catch (err) {
            if (err && err.code === 'auth/popup-closed-by-user') {
                throw new Error('已取消 Google 雲端硬碟授權。');
            }
            if (err && err.code === 'auth/popup-blocked') {
                throw new Error('瀏覽器封鎖了授權視窗，請允許彈出視窗後再點一次上傳照片。');
            }
            throw err;
        }
        throw new Error('未能取得 Google 雲端硬碟存取權限，請再試一次。');
    }

    async function enterDemoMode() {
        mode = 'demo';
        currentUser = makeDemoUser();
        try { localStorage.setItem('tripnote_demo_signed_in', '1'); } catch (e) {}
        const existing = await demoGetIndex();
        if (Object.keys(existing).length === 0) {
            const sample = window.TripState.createSampleDemoTrip(currentUser);
            await createTrip(currentUser, sample);
        }
        if (authCallback) authCallback(currentUser);
        return currentUser;
    }

    async function signOut() {
        clearDriveToken();
        try { await localforage.removeItem('tn_last_user'); } catch (e) {}
        if (mode === 'firebase' && auth) {
            await auth.signOut();
        } else {
            currentUser = null;
            try { localStorage.removeItem('tripnote_demo_signed_in'); } catch (e) {}
            if (authCallback) authCallback(null);
        }
    }

    // 省連線數：背景閒置自動離線，回前景自動重連
    function setConnectionActive(online) {
        if (mode !== 'firebase' || !db) return;
        try {
            if (online) db.goOnline();
            else db.goOffline();
        } catch (e) {}
    }

    // =====================================================================
    // 💾 本機體驗模式與離線快取輔助
    // =====================================================================
    async function demoGetIndex() { return (await localforage.getItem('tn_demo_index')) || {}; }
    async function demoSaveIndex(idx) { await localforage.setItem('tn_demo_index', idx); }
    async function demoGetTrip(tripId) { return await localforage.getItem(`tn_demo_trip_${tripId}`); }
    async function demoSaveTrip(tripId, data) { await localforage.setItem(`tn_demo_trip_${tripId}`, data); }

    // =====================================================================
    // 🗂️ 多行程 CRUD（大廳）+ 行程數量上限保護
    // =====================================================================
    async function listUserTrips(uid) {
        if (mode === 'firebase' && db) {
            if (isOffline()) {
                return (await localforage.getItem(`tn_cache_lobby_${uid}`)) || [];
            }
            try {
                const snap = await db.ref(`userTrips/${uid}`).once('value');
                const raw = snap.val() || {};
                const list = Object.entries(raw)
                    .map(([id, info]) => ({ id, ...info }))
                    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
                await localforage.setItem(`tn_cache_lobby_${uid}`, list).catch(() => {});
                return list;
            } catch (err) {
                const cached = await localforage.getItem(`tn_cache_lobby_${uid}`).catch(() => null);
                if (cached) return cached;
                throw err;
            }
        }
        const idx = await demoGetIndex();
        return Object.entries(idx)
            .map(([id, info]) => ({ id, ...info }))
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    async function createTrip(user, tripData) {
        const existingList = await listUserTrips(user.uid);
        if (existingList.length >= MAX_TRIPS) {
            throw new Error(`免費版每帳號上限為 ${MAX_TRIPS} 個行程，請先刪除不需要的舊行程再建立。`);
        }

        const normalized = window.TripState.normalizeTripData(tripData);
        const tripId = normalized.meta.id || window.TripState.genId('trip');
        normalized.meta.id = tripId;
        normalized.meta.ownerUid = user.uid;
        normalized.meta.ownerName = user.displayName || '旅人';
        normalized.meta.ownerEmail = user.email || '';
        normalized.meta.createdAt = normalized.meta.createdAt || Date.now();
        normalized.meta.updatedAt = Date.now();

        const summary = {
            role: 'owner',
            title: String(normalized.meta.title || '我的行程').slice(0, 120),
            subtitle: String(normalized.meta.subtitle || '').slice(0, 200),
            currency: normalized.meta.currency || 'JPY',
            coverUrl: String(normalized.meta.coverUrl || '').slice(0, 600),
            dayCount: normalized.days.length,
            updatedAt: normalized.meta.updatedAt
        };

        if (mode === 'firebase' && db) {
            const memberRecord = {
                role: 'owner',
                name: user.displayName || '旅人',
                email: user.email || '',
                photoURL: user.photoURL || '',
                joinedAt: Date.now()
            };
            await db.ref(`trips/${tripId}`).set({
                meta: normalized.meta,
                members: { [user.uid]: memberRecord },
                data: normalized
            });
            await db.ref(`userTrips/${user.uid}/${tripId}`).set(summary);
            await localforage.setItem(`tn_cache_${tripId}`, normalized).catch(() => {});
            return tripId;
        }

        await demoSaveTrip(tripId, normalized);
        const idx = await demoGetIndex();
        idx[tripId] = summary;
        await demoSaveIndex(idx);
        return tripId;
    }

    async function duplicateTrip(user, sourceTripId) {
        let sourceData = null;
        if (mode === 'firebase' && db) {
            const snap = await db.ref(`trips/${sourceTripId}/data`).once('value');
            sourceData = snap.val();
        } else {
            sourceData = await demoGetTrip(sourceTripId);
        }
        if (!sourceData) throw new Error('找不到來源行程');

        const cloned = JSON.parse(JSON.stringify(sourceData));
        cloned.meta.id = window.TripState.genId('trip');
        cloned.meta.title = `${cloned.meta.title || '旅程'}（副本）`.slice(0, 120);
        cloned.meta.createdAt = Date.now();
        cloned.meta.updatedAt = Date.now();
        return await createTrip(user, cloned);
    }

    async function deleteOrLeaveTrip(user, tripId, role) {
        await localforage.removeItem(`tn_cache_${tripId}`).catch(() => {});
        if (mode === 'firebase' && db) {
            if (role === 'owner') {
                // 清理所有關聯的公開分享與協作邀請（不留孤兒垃圾資料）
                try {
                    const invSnap = await db.ref(`trips/${tripId}/invitesIndex`).once('value');
                    const invTokens = Object.keys(invSnap.val() || {});
                    for (const tok of invTokens) {
                        await db.ref(`invites/${tok}`).remove().catch(() => {});
                    }
                    const shSnap = await db.ref(`trips/${tripId}/sharesIndex`).once('value');
                    const shTokens = Object.keys(shSnap.val() || {});
                    for (const tok of shTokens) {
                        await db.ref(`publicShares/${tok}`).remove().catch(() => {});
                    }
                } catch (e) {}
                await db.ref(`trips/${tripId}`).remove();
            } else {
                await db.ref(`trips/${tripId}/members/${user.uid}`).remove().catch(() => {});
            }
            await db.ref(`userTrips/${user.uid}/${tripId}`).remove();
            return;
        }
        await localforage.removeItem(`tn_demo_trip_${tripId}`);
        const idx = await demoGetIndex();
        delete idx[tripId];
        await demoSaveIndex(idx);
    }

    // =====================================================================
    // 🔄 即時同步、獨立核取狀態 (checks)、離線快取回退
    // =====================================================================
    function subscribeTrip(tripId, { onData, onChecks, onLock, onMembers, onError, onOfflineFallback }) {
        if (mode === 'firebase' && db) {
            if (isOffline()) {
                Promise.all([
                    localforage.getItem(`tn_cache_${tripId}`),
                    localforage.getItem(`tn_checks_${tripId}`)
                ]).then(([cached, cachedChecks]) => {
                    if (cached) {
                        if (onOfflineFallback) onOfflineFallback();
                        if (onChecks) onChecks(cachedChecks || {});
                        if (onData) onData(window.TripState.normalizeTripData(cached, tripId));
                    } else if (onError) {
                        onError(new Error('目前離線且本機尚未快取此行程，請連上網路後開啟一次即可離線瀏覽。'));
                    }
                });
                return () => {};
            }

            let gotRemote = false;
            const dataRef = db.ref(`trips/${tripId}/data`);
            const checksRef = db.ref(`trips/${tripId}/checks`);
            const lockRef = db.ref(`trips/${tripId}/lock`);
            const membersRef = db.ref(`trips/${tripId}/members`);

            const fallbackTimer = setTimeout(async () => {
                if (gotRemote) return;
                const cached = await localforage.getItem(`tn_cache_${tripId}`).catch(() => null);
                const cachedChecks = await localforage.getItem(`tn_checks_${tripId}`).catch(() => ({}));
                if (cached && !gotRemote) {
                    if (onOfflineFallback) onOfflineFallback();
                    if (onChecks) onChecks(cachedChecks || {});
                    if (onData) onData(window.TripState.normalizeTripData(cached, tripId));
                }
            }, 3500);

            const dataHandler = (snap) => {
                gotRemote = true;
                clearTimeout(fallbackTimer);
                const val = snap.val();
                if (!val) {
                    if (onError) onError(new Error('找不到此行程，可能已被擁有者刪除。'));
                    return;
                }
                const normalized = window.TripState.normalizeTripData(val, tripId);
                localforage.setItem(`tn_cache_${tripId}`, normalized).catch(() => {});

                if (currentUser && !currentUser.isDemo) {
                    db.ref(`userTrips/${currentUser.uid}/${tripId}`)
                        .update({
                            title: String(normalized.meta.title || '我的行程').slice(0, 120),
                            subtitle: String(normalized.meta.subtitle || '').slice(0, 200),
                            currency: normalized.meta.currency || 'JPY',
                            coverUrl: String(normalized.meta.coverUrl || '').slice(0, 600),
                            dayCount: normalized.days.length,
                            updatedAt: normalized.meta.updatedAt || Date.now()
                        })
                        .catch(() => {});
                }
                if (onData) onData(normalized);
            };
            const checksHandler = (snap) => {
                const map = snap.val() || {};
                localforage.setItem(`tn_checks_${tripId}`, map).catch(() => {});
                if (onChecks) onChecks(map);
            };
            const lockHandler = (snap) => { if (onLock) onLock(snap.val()); };
            const membersHandler = (snap) => { if (onMembers) onMembers(snap.val() || {}); };

            dataRef.on('value', dataHandler, async (err) => {
                clearTimeout(fallbackTimer);
                if (err && err.code === 'PERMISSION_DENIED') {
                    if (currentUser) {
                        db.ref(`userTrips/${currentUser.uid}/${tripId}`).remove().catch(() => {});
                    }
                    if (onError) onError(new Error('您已無權限存取此行程（可能已被擁有者移除或行程已刪除）。'));
                    return;
                }
                const cached = await localforage.getItem(`tn_cache_${tripId}`).catch(() => null);
                if (cached) {
                    if (onOfflineFallback) onOfflineFallback();
                    if (onData) onData(window.TripState.normalizeTripData(cached, tripId));
                } else if (onError) {
                    onError(err);
                }
            });
            checksRef.on('value', checksHandler);
            lockRef.on('value', lockHandler);
            membersRef.on('value', membersHandler);

            return () => {
                clearTimeout(fallbackTimer);
                dataRef.off('value', dataHandler);
                checksRef.off('value', checksHandler);
                lockRef.off('value', lockHandler);
                membersRef.off('value', membersHandler);
            };
        }

        Promise.all([demoGetTrip(tripId), localforage.getItem(`tn_demo_checks_${tripId}`)]).then(([val, checks]) => {
            if (!val) { if (onError) onError(new Error('找不到此行程')); return; }
            if (onChecks) onChecks(checks || {});
            if (onData) onData(window.TripState.normalizeTripData(val, tripId));
            if (onMembers && currentUser) {
                onMembers({ [currentUser.uid]: { role: 'owner', name: currentUser.displayName, email: currentUser.email } });
            }
        });
        return () => {};
    }

    async function fetchTripOnce(tripId) {
        if (mode === 'firebase' && db) {
            const [dataSnap, checksSnap] = await Promise.all([
                db.ref(`trips/${tripId}/data`).once('value'),
                db.ref(`trips/${tripId}/checks`).once('value')
            ]);
            const val = dataSnap.val();
            if (!val) return null;
            return {
                tripData: window.TripState.normalizeTripData(val, tripId),
                checks: checksSnap.val() || {}
            };
        }
        const val = await demoGetTrip(tripId);
        const checks = (await localforage.getItem(`tn_demo_checks_${tripId}`)) || {};
        return val ? { tripData: window.TripState.normalizeTripData(val, tripId), checks } : null;
    }

    /**
     * 🎯 獨立核取狀態更新 (trips/{tripId}/checks/{itemId})：
     * 與 trips/{tripId}/data 完全解耦，絕不被編輯者的整份存檔覆蓋，也不受拖曳排序位移影響！
     */
    async function setItemCheck(tripId, itemId, checked) {
        if (!tripId || !itemId) return false;
        const val = !!checked;
        if (mode === 'firebase' && db) {
            await db.ref(`trips/${tripId}/checks/${itemId}`).set(val);
            return true;
        }
        const cur = (await localforage.getItem(`tn_demo_checks_${tripId}`)) || {};
        cur[itemId] = val;
        await localforage.setItem(`tn_demo_checks_${tripId}`, cur);
        return true;
    }

    async function saveTripData(tripId, tripData, user) {
        const clean = window.TripState.normalizeTripData(tripData, tripId);
        clean.meta.updatedAt = Date.now();
        clean.meta.title = String(clean.meta.title || '我的行程').slice(0, 120);
        clean.meta.subtitle = String(clean.meta.subtitle || '').slice(0, 200);
        clean.meta.coverUrl = String(clean.meta.coverUrl || '').slice(0, 600);

        const summary = {
            title: clean.meta.title,
            subtitle: clean.meta.subtitle,
            currency: clean.meta.currency,
            coverUrl: clean.meta.coverUrl,
            dayCount: clean.days.length,
            updatedAt: clean.meta.updatedAt
        };

        await localforage.setItem(`tn_cache_${tripId}`, clean).catch(() => {});

        if (mode === 'firebase' && db) {
            await db.ref(`trips/${tripId}/data`).set(clean);
            // 僅更新允許協作者修改的欄位，絕不觸動 ownerUid
            await db.ref(`trips/${tripId}/meta`).update({
                title: clean.meta.title,
                subtitle: clean.meta.subtitle,
                currency: clean.meta.currency,
                coverUrl: clean.meta.coverUrl,
                updatedAt: clean.meta.updatedAt
            });
            if (user) {
                await db.ref(`userTrips/${user.uid}/${tripId}`).update(summary).catch(() => {});
            }
            // 🔄 若此行程已開啟「固定公開唯讀分享連結」，自動同步最新內容到該網址！
            const ps = clean.meta && clean.meta.publicShare;
            if (ps && ps.active && ps.token) {
                syncPublicShareSnapshot(tripId, clean, ps.token, ps.days, user).catch(() => {});
            }
            return true;
        }

        await demoSaveTrip(tripId, clean);
        const idx = await demoGetIndex();
        idx[tripId] = Object.assign({ role: 'owner' }, idx[tripId] || {}, summary);
        await demoSaveIndex(idx);
        return true;
    }

    /**
     * 🎯 單格原子更新：專供唯讀模式打勾使用，絕不覆蓋其他旅伴正在編輯的文字！
     */
    async function updateTripField(tripId, relativeDataPath, value, fullTripForLocalCache) {
        if (fullTripForLocalCache) {
            await localforage.setItem(`tn_cache_${tripId}`, fullTripForLocalCache).catch(() => {});
        }
        if (mode === 'firebase' && db) {
            await db.ref(`trips/${tripId}/data/${relativeDataPath}`).set(value);
            return true;
        }
        if (fullTripForLocalCache) {
            await demoSaveTrip(tripId, fullTripForLocalCache);
        }
        return true;
    }

    async function acquireLock(tripId, user) {
        if (mode !== 'firebase' || !db) return { acquired: true, holder: null };
        const lockRef = db.ref(`trips/${tripId}/lock`);
        return new Promise((resolve, reject) => {
            lockRef.transaction(
                (currentLock) => {
                    const now = Date.now();
                    if (!currentLock || currentLock.deviceId === myDeviceId || now - (currentLock.timestamp || 0) > LOCK_TIMEOUT_MS) {
                        return { uid: user.uid, name: user.displayName || '旅人', deviceId: myDeviceId, timestamp: now };
                    }
                    return;
                },
                (err, committed, snap) => {
                    if (err) return reject(err);
                    if (committed) {
                        lockRef.onDisconnect().remove();
                        resolve({ acquired: true, holder: snap.val() });
                    } else {
                        resolve({ acquired: false, holder: snap.val() });
                    }
                }
            );
        });
    }

    async function forceTakeoverLock(tripId, user) {
        if (mode !== 'firebase' || !db) return true;
        const lockRef = db.ref(`trips/${tripId}/lock`);
        await lockRef.set({ uid: user.uid, name: user.displayName || '旅人', deviceId: myDeviceId, timestamp: Date.now() });
        lockRef.onDisconnect().remove();
        return true;
    }

    async function refreshLock(tripId) {
        if (mode !== 'firebase' || !db) return;
        await db.ref(`trips/${tripId}/lock`).update({ timestamp: Date.now() }).catch(() => {});
    }

    async function releaseLock(tripId) {
        if (mode !== 'firebase' || !db) return;
        const lockRef = db.ref(`trips/${tripId}/lock`);
        await lockRef.remove().catch(() => {});
        await lockRef.onDisconnect().cancel().catch(() => {});
    }

    async function verifyLockOwnership(tripId) {
        if (mode !== 'firebase' || !db) return true;
        const snap = await db.ref(`trips/${tripId}/lock`).once('value');
        const cur = snap.val();
        return !!(cur && cur.deviceId === myDeviceId);
    }

    // =====================================================================
    // 🖼️ 照片上傳：Firebase 模式存「使用者自己的 Google Drive (drive.file)」
    //    Demo 模式存本機 IndexedDB
    // =====================================================================
    function compressToBlobAndDataUrl(file, maxWidth = IMG_MAX_W, quality = IMG_QUALITY) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => {
                const img = new Image();
                img.onload = () => {
                    let w = img.width;
                    let h = img.height;
                    if (w > maxWidth) {
                        h = Math.round((h * maxWidth) / w);
                        w = maxWidth;
                    }
                    const canvas = document.createElement('canvas');
                    canvas.width = w;
                    canvas.height = h;
                    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
                    const dataUrl = canvas.toDataURL('image/jpeg', quality);
                    canvas.toBlob(
                        (blob) => {
                            if (!blob) return reject(new Error('圖片壓縮失敗'));
                            resolve({ blob, dataUrl });
                        },
                        'image/jpeg',
                        quality
                    );
                };
                img.onerror = () => reject(new Error('圖片讀取失敗'));
                img.src = e.target.result;
            };
            reader.onerror = () => reject(new Error('檔案讀取失敗'));
            reader.readAsDataURL(file);
        });
    }

    async function findOrCreateDriveFolder(token) {
        if (cachedDriveFolderId) return cachedDriveFolderId;
        const q = encodeURIComponent(`name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
        const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&spaces=drive`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (searchRes.status === 401) {
            clearDriveToken();
            throw new Error('DRIVE_TOKEN_EXPIRED');
        }
        if (!searchRes.ok) {
            const errBody = await searchRes.text().catch(() => '');
            if (errBody.includes('accessNotConfigured') || errBody.includes('has not been used')) {
                throw new Error('Google Drive API 尚未在專案中啟用，請稍候片刻再試。');
            }
            throw new Error('無法存取 Google 雲端硬碟（HTTP ' + searchRes.status + '）');
        }
        const data = await searchRes.json();
        if (data.files && data.files.length > 0) {
            cachedDriveFolderId = data.files[0].id;
            return cachedDriveFolderId;
        }
        const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                name: DRIVE_FOLDER_NAME,
                mimeType: 'application/vnd.google-apps.folder'
            })
        });
        if (!createRes.ok) throw new Error('建立 Google Drive 資料夾失敗');
        const created = await createRes.json();
        cachedDriveFolderId = created.id;
        return cachedDriveFolderId;
    }

    async function uploadToGoogleDrive(blob, filename) {
        let token = await ensureDriveToken();
        let folderId;
        try {
            folderId = await findOrCreateDriveFolder(token);
        } catch (err) {
            if (err.message === 'DRIVE_TOKEN_EXPIRED') {
                token = await ensureDriveToken();
                folderId = await findOrCreateDriveFolder(token);
            } else {
                throw err;
            }
        }

        const safeName = `tripnote_${Date.now()}_${(filename || 'photo').replace(/[^a-zA-Z0-9._-]/g, '')}.jpg`;
        const metadata = { name: safeName, parents: [folderId], mimeType: 'image/jpeg' };
        const form = new FormData();
        form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
        form.append('file', blob, safeName);

        const upRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: form
        });
        if (!upRes.ok) throw new Error('上傳至 Google 雲端硬碟失敗（HTTP ' + upRes.status + '）');
        const upJson = await upRes.json();
        const fileId = upJson.id;

        // 設為「知道連結即可檢視」讓旅伴與跨裝置免重登也能看縮圖
        await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ role: 'reader', type: 'anyone' })
        }).catch(() => {});

        return {
            imgId: `drv:${fileId}`,
            dataUrl: `https://lh3.googleusercontent.com/d/${fileId}`
        };
    }

    async function uploadTripImage(tripId, file) {
        const { blob, dataUrl } = await compressToBlobAndDataUrl(file);
        if (mode === 'firebase') {
            return await uploadToGoogleDrive(blob, file.name);
        }
        // 本機體驗模式
        const imgId = window.TripState.genId('img');
        await localforage.setItem(`tn_img_${tripId}_${imgId}`, dataUrl);
        return { imgId, dataUrl };
    }

    async function getTripImage(tripId, imgId) {
        if (!imgId) return null;
        if (imgId.startsWith('drv:')) {
            return `https://lh3.googleusercontent.com/d/${imgId.slice(4)}`;
        }
        if (imgId.startsWith('http://') || imgId.startsWith('https://')) {
            return imgId;
        }
        try {
            return await localforage.getItem(`tn_img_${tripId}_${imgId}`);
        } catch (e) {
            return null;
        }
    }

    async function deleteTripImage(tripId, imgId) {
        if (!imgId) return;
        if (imgId.startsWith('drv:')) {
            if (driveAccessToken && Date.now() < driveTokenExpiresAt) {
                const fileId = imgId.slice(4);
                fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
                    method: 'DELETE',
                    headers: { Authorization: `Bearer ${driveAccessToken}` }
                }).catch(() => {});
            }
            return;
        }
        await localforage.removeItem(`tn_img_${tripId}_${imgId}`).catch(() => {});
    }

    // =====================================================================
    // 🤝 7 天過期協作邀請 + 一鍵作廢 + 唯讀分享（自動附 LINE 外開參數）
    // =====================================================================
    async function createInviteLink(tripId, tripMeta, user) {
        if (mode !== 'firebase' || !db) {
            throw new Error('協作邀請功能僅於 Google 雲端登入模式提供。');
        }
        const token = window.TripState.genToken(24);
        const expiresAt = Date.now() + INVITE_DAYS * 86400000;
        await db.ref(`invites/${token}`).set({
            tripId,
            title: String(tripMeta.title || '旅遊行程').slice(0, 120),
            ownerUid: user.uid,
            ownerName: user.displayName || '旅人',
            active: true,
            createdAt: Date.now(),
            expiresAt
        });
        await db.ref(`trips/${tripId}/invitesIndex/${token}`).set(true);
        const base = window.location.origin + window.location.pathname;
        return { url: `${base}?invite=${token}&openExternalBrowser=1`, expiresAt };
    }

    async function revokeAllInvites(tripId) {
        if (mode !== 'firebase' || !db) return 0;
        const snap = await db.ref(`trips/${tripId}/invitesIndex`).once('value');
        const tokens = Object.keys(snap.val() || {});
        for (const tok of tokens) {
            await db.ref(`invites/${tok}/active`).set(false).catch(() => {});
        }
        await db.ref(`trips/${tripId}/invitesIndex`).remove().catch(() => {});
        return tokens.length;
    }

    async function acceptInvite(token, user) {
        if (mode !== 'firebase' || !db) throw new Error('目前為本機體驗模式，無法加入雲端協作行程。');
        const invSnap = await db.ref(`invites/${token}`).once('value');
        const inv = invSnap.val();
        if (!inv || !inv.active || !inv.tripId) {
            throw new Error('此協作邀請連結無效或已被擁有者作廢。');
        }
        if (inv.expiresAt && Date.now() > inv.expiresAt) {
            throw new Error('此協作邀請連結已超過 7 天有效期，請向行程擁有者索取新連結。');
        }
        const tripId = inv.tripId;
        await db.ref(`trips/${tripId}/members/${user.uid}`).set({
            role: 'editor',
            name: user.displayName || '旅伴',
            email: user.email || '',
            photoURL: user.photoURL || '',
            inviteToken: token,
            joinedAt: Date.now()
        });
        const metaSnap = await db.ref(`trips/${tripId}/meta`).once('value');
        const meta = metaSnap.val() || {};
        await db.ref(`userTrips/${user.uid}/${tripId}`).set({
            role: 'editor',
            title: String(meta.title || inv.title || '協作行程').slice(0, 120),
            subtitle: String(meta.subtitle || '').slice(0, 200),
            currency: meta.currency || 'JPY',
            coverUrl: String(meta.coverUrl || '').slice(0, 600),
            dayCount: 1,
            updatedAt: meta.updatedAt || Date.now()
        });
        return tripId;
    }

    async function removeMember(tripId, memberUid) {
        if (mode !== 'firebase' || !db) return;
        await db.ref(`trips/${tripId}/members/${memberUid}`).remove();
    }

    async function syncPublicShareSnapshot(tripId, tripData, token, selectedDayIndexes, user) {
        if (mode !== 'firebase' || !db || !token) return;
        const daysToShare =
            Array.isArray(selectedDayIndexes) && selectedDayIndexes.length
                ? selectedDayIndexes.map((idx) => tripData.days[idx]).filter(Boolean)
                : tripData.days;

        const snapshot = {
            schemaVersion: 2,
            meta: {
                id: tripId,
                title: tripData.meta.title,
                subtitle: tripData.meta.subtitle,
                currency: tripData.meta.currency,
                coverUrl: tripData.meta.coverUrl || '',
                ownerName: tripData.meta.ownerName || (user && user.displayName) || ''
            },
            days: daysToShare,
            transport: [],
            hotels: [],
            shopping: [],
            budget: { payers: [], items: [] },
            todo: { bookings: [], people: [] }
        };

        await db.ref(`publicShares/${token}`).set({
            tripId,
            ownerUid: user ? user.uid : tripData.meta.ownerUid || '',
            updatedAt: Date.now(),
            snapshot
        });
        await db.ref(`trips/${tripId}/sharesIndex/${token}`).set(true);
    }

    async function createPublicShare(tripId, tripData, selectedDayIndexes, user, forceNewToken = false) {
        if (mode !== 'firebase' || !db) throw new Error('公開唯讀分享網址僅於 Google 雲端登入模式提供。');
        const existing = tripData.meta && tripData.meta.publicShare;
        if (forceNewToken && existing && existing.token) {
            await db.ref(`publicShares/${existing.token}`).remove().catch(() => {});
            await db.ref(`trips/${tripId}/sharesIndex/${existing.token}`).remove().catch(() => {});
        }
        const token = (!forceNewToken && existing && existing.active && existing.token)
            ? existing.token
            : window.TripState.genToken(20);

        await syncPublicShareSnapshot(tripId, tripData, token, selectedDayIndexes, user);
        const daysVal = Array.isArray(selectedDayIndexes) && selectedDayIndexes.length ? selectedDayIndexes : 'all';
        tripData.meta.publicShare = { token, days: daysVal, active: true, updatedAt: Date.now() };
        await db.ref(`trips/${tripId}/data/meta/publicShare`).set(tripData.meta.publicShare).catch(() => {});

        const base = window.location.origin + window.location.pathname;
        return `${base}?view=${token}&openExternalBrowser=1`;
    }

    async function revokePublicShare(tripId, tripData) {
        if (mode !== 'firebase' || !db) return;
        const ps = tripData.meta && tripData.meta.publicShare;
        if (ps && ps.token) {
            await db.ref(`publicShares/${ps.token}`).remove().catch(() => {});
            await db.ref(`trips/${tripId}/sharesIndex/${ps.token}`).remove().catch(() => {});
        }
        tripData.meta.publicShare = null;
        await db.ref(`trips/${tripId}/data/meta/publicShare`).remove().catch(() => {});
    }

    async function loadPublicShare(token) {
        if (mode !== 'firebase' || !db) throw new Error('Firebase 尚未設定，無法載入公開分享連結。');
        const snap = await db.ref(`publicShares/${token}`).once('value');
        const val = snap.val();
        if (!val || !val.snapshot) throw new Error('找不到此分享行程，可能已被刪除或網址不完整。');
        return {
            tripData: window.TripState.normalizeTripData(val.snapshot, val.tripId || 'shared')
        };
    }

    // =====================================================================
    // 🗑️ 一鍵徹底刪除帳號與全部雲端資料
    // =====================================================================
    async function deleteAccountAndAllData(user) {
        if (mode === 'demo') {
            await localforage.clear();
            try { localStorage.removeItem('tripnote_demo_signed_in'); } catch (e) {}
            currentUser = null;
            if (authCallback) authCallback(null);
            return;
        }
        if (!auth || !auth.currentUser) throw new Error('尚未登入');

        // 1. 刪除該帳號所有擁有的行程（含分享與邀請），退出協作行程
        const trips = await listUserTrips(user.uid);
        for (const t of trips) {
            await deleteOrLeaveTrip(user, t.id, t.role || 'owner').catch(() => {});
        }
        await db.ref(`userTrips/${user.uid}`).remove().catch(() => {});
        await localforage.clear().catch(() => {});
        clearDriveToken();

        // 2. 刪除 Firebase Auth 帳號（若需近期重新驗證則自動引導再驗一次）
        try {
            await auth.currentUser.delete();
        } catch (err) {
            if (err && err.code === 'auth/requires-recent-login') {
                const provider = buildGoogleProvider();
                await auth.currentUser.reauthenticateWithPopup(provider);
                await auth.currentUser.delete();
            } else {
                throw err;
            }
        }
    }

    return {
        isFirebaseConfigured,
        getMode,
        getDeviceId,
        getCurrentUser,
        isOffline,
        init,
        signInWithGoogle,
        enterDemoMode,
        signOut,
        setConnectionActive,
        listUserTrips,
        createTrip,
        duplicateTrip,
        deleteOrLeaveTrip,
        subscribeTrip,
        fetchTripOnce,
        saveTripData,
        setItemCheck,
        updateTripField,
        acquireLock,
        forceTakeoverLock,
        refreshLock,
        releaseLock,
        verifyLockOwnership,
        uploadTripImage,
        getTripImage,
        deleteTripImage,
        createInviteLink,
        revokeAllInvites,
        acceptInvite,
        removeMember,
        createPublicShare,
        revokePublicShare,
        loadPublicShare,
        deleteAccountAndAllData,
        MAX_TRIPS,
        INVITE_DAYS
    };
})();
