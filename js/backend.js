// =========================================================================
// ☁️ 統一後端層：Firebase Spark 免費方案 + 本機體驗模式（Demo Mode）
// - Google 帳號登入 (Firebase Auth)
// - 多行程雲端同步 (Firebase Realtime Database)
// - 壓縮圖片存入獨立 DB 節點 + IndexedDB 本地快取（免開 Blaze 付費 Storage）
// - 旅伴即時協作邀請 (?invite=TOKEN) + 編輯鎖防搶奪
// - 公開唯讀分享 (?view=TOKEN) 免登入瀏覽
// =========================================================================

window.TripBackend = (function () {
    const cfg = window.APP_CONFIG || {};
    const fbCfg = cfg.firebaseConfig || {};
    const MAX_IMAGES = cfg.MAX_IMAGES_PER_TRIP || 25;
    const IMG_MAX_W = cfg.IMAGE_MAX_WIDTH || 760;
    const IMG_QUALITY = cfg.IMAGE_QUALITY || 0.62;
    const LOCK_TIMEOUT_MS = 180000; // 3 分鐘無心跳視為斷線

    let auth = null;
    let db = null;
    let mode = 'demo'; // 'firebase' | 'demo'
    let currentUser = null;
    let authCallback = null;

    // 記憶體圖片快取，避免重複下載
    const imageMemoryCache = new Map();

    // Device ID（辨識同一帳號多裝置編輯鎖）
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

    function getMode() {
        return mode;
    }

    function getDeviceId() {
        return myDeviceId;
    }

    function getCurrentUser() {
        return currentUser;
    }

    // =====================================================================
    // 🔐 初始化與認證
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

                // 處理手機 Redirect 登入回來後的錯誤（若有）
                auth.getRedirectResult().catch((err) => {
                    console.warn('Google Redirect 登入錯誤：', err);
                });

                auth.onAuthStateChanged((user) => {
                    if (user) {
                        currentUser = {
                            uid: user.uid,
                            displayName: user.displayName || '旅人',
                            email: user.email || '',
                            photoURL: user.photoURL || '',
                            isDemo: false
                        };
                    } else {
                        currentUser = null;
                    }
                    if (authCallback) authCallback(currentUser);
                });
                return;
            } catch (e) {
                console.error('Firebase 初始化失敗，切換至本機模式：', e);
            }
        }

        // 未設定 Firebase 時停留在登入畫面（可點本機體驗模式）
        mode = 'demo';
        try {
            if (localStorage.getItem('tripnote_demo_signed_in') === '1') {
                currentUser = makeDemoUser();
            } else {
                currentUser = null;
            }
        } catch (e) {
            currentUser = null;
        }
        setTimeout(() => {
            if (authCallback) authCallback(currentUser);
        }, 0);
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
        if (mode !== 'firebase' || !auth) {
            throw new Error('FIREBASE_NOT_CONFIGURED');
        }
        const provider = new firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        const isStandalone = window.navigator.standalone || window.matchMedia('(display-mode: standalone)').matches;
        try {
            if (isStandalone) {
                await auth.signInWithRedirect(provider);
                return;
            }
            await auth.signInWithPopup(provider);
        } catch (err) {
            if (
                err.code === 'auth/popup-blocked' ||
                err.code === 'auth/operation-not-supported-in-this-environment'
            ) {
                await auth.signInWithRedirect(provider);
            } else {
                throw err;
            }
        }
    }

    async function enterDemoMode() {
        mode = 'demo';
        currentUser = makeDemoUser();
        try {
            localStorage.setItem('tripnote_demo_signed_in', '1');
        } catch (e) {}

        // 若本機還沒有任何行程，自動建立一趟豐富的範例行程
        const existing = await demoGetIndex();
        if (Object.keys(existing).length === 0) {
            const sample = window.TripState.createSampleDemoTrip(currentUser);
            await createTrip(currentUser, sample);
        }
        if (authCallback) authCallback(currentUser);
        return currentUser;
    }

    async function signOut() {
        if (mode === 'firebase' && auth) {
            await auth.signOut();
        } else {
            currentUser = null;
            try {
                localStorage.removeItem('tripnote_demo_signed_in');
            } catch (e) {}
            if (authCallback) authCallback(null);
        }
    }

    // =====================================================================
    // 💾 本機體驗模式 (IndexedDB via localforage) 輔助
    // =====================================================================
    async function demoGetIndex() {
        return (await localforage.getItem('tn_demo_index')) || {};
    }
    async function demoSaveIndex(idx) {
        await localforage.setItem('tn_demo_index', idx);
    }
    async function demoGetTrip(tripId) {
        return await localforage.getItem(`tn_demo_trip_${tripId}`);
    }
    async function demoSaveTrip(tripId, data) {
        await localforage.setItem(`tn_demo_trip_${tripId}`, data);
    }

    // =====================================================================
    // 🗂️ 多行程 CRUD（大廳）
    // =====================================================================
    async function listUserTrips(uid) {
        if (mode === 'firebase' && db) {
            const snap = await db.ref(`userTrips/${uid}`).once('value');
            const raw = snap.val() || {};
            return Object.entries(raw)
                .map(([id, info]) => ({ id, ...info }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
        const idx = await demoGetIndex();
        return Object.entries(idx)
            .map(([id, info]) => ({ id, ...info }))
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    async function createTrip(user, tripData) {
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
            title: normalized.meta.title,
            subtitle: normalized.meta.subtitle,
            currency: normalized.meta.currency,
            coverUrl: normalized.meta.coverUrl || '',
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
        const newTripId = window.TripState.genId('trip');
        cloned.meta.id = newTripId;
        cloned.meta.title = `${cloned.meta.title || '旅程'}（副本）`;
        cloned.meta.createdAt = Date.now();
        cloned.meta.updatedAt = Date.now();
        // 複製時不重複複製原圖以避免佔用雙倍免費額度，清除圖片參考
        stripImageIds(cloned);

        await createTrip(user, cloned);
        return newTripId;
    }

    function stripImageIds(trip) {
        (trip.days || []).forEach((d) =>
            (d.items || []).forEach((it) => {
                it.imageIds = [];
                (it.subs || []).forEach((s) => (s.imageIds = []));
            })
        );
        (trip.transport || []).forEach((t) => (t.imageIds = []));
        (trip.hotels || []).forEach((h) => (h.imageIds = []));
        (trip.shopping || []).forEach((s) => (s.imageIds = []));
        (trip.budget?.items || []).forEach((b) => (b.imageIds = []));
        (trip.todo?.bookings || []).forEach((bk) => (bk.imageIds = []));
    }

    async function deleteOrLeaveTrip(user, tripId, role) {
        if (mode === 'firebase' && db) {
            if (role === 'owner') {
                await db.ref(`tripImages/${tripId}`).remove().catch(() => {});
                await db.ref(`trips/${tripId}`).remove();
            } else {
                await db.ref(`trips/${tripId}/members/${user.uid}`).remove();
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
    // 🔄 即時同步與編輯鎖
    // =====================================================================
    function subscribeTrip(tripId, { onData, onLock, onMembers, onError }) {
        if (mode === 'firebase' && db) {
            const dataRef = db.ref(`trips/${tripId}/data`);
            const lockRef = db.ref(`trips/${tripId}/lock`);
            const membersRef = db.ref(`trips/${tripId}/members`);

            const dataHandler = (snap) => {
                const val = snap.val();
                if (!val) {
                    if (onError) onError(new Error('找不到此行程，或您已無存取權限'));
                    return;
                }
                if (onData) onData(window.TripState.normalizeTripData(val, tripId));
            };
            const lockHandler = (snap) => {
                if (onLock) onLock(snap.val());
            };
            const membersHandler = (snap) => {
                if (onMembers) onMembers(snap.val() || {});
            };

            dataRef.on('value', dataHandler, (err) => onError && onError(err));
            lockRef.on('value', lockHandler);
            membersRef.on('value', membersHandler);

            return () => {
                dataRef.off('value', dataHandler);
                lockRef.off('value', lockHandler);
                membersRef.off('value', membersHandler);
            };
        }

        // 本機模式
        demoGetTrip(tripId).then((val) => {
            if (!val) {
                if (onError) onError(new Error('找不到此行程'));
                return;
            }
            if (onData) onData(window.TripState.normalizeTripData(val, tripId));
            if (onMembers && currentUser) {
                onMembers({
                    [currentUser.uid]: {
                        role: 'owner',
                        name: currentUser.displayName,
                        email: currentUser.email
                    }
                });
            }
        });
        return () => {};
    }

    async function saveTripData(tripId, tripData, user) {
        const clean = window.TripState.normalizeTripData(tripData, tripId);
        clean.meta.updatedAt = Date.now();

        const summary = {
            title: clean.meta.title,
            subtitle: clean.meta.subtitle,
            currency: clean.meta.currency,
            coverUrl: clean.meta.coverUrl || '',
            dayCount: clean.days.length,
            updatedAt: clean.meta.updatedAt
        };

        // 同步快取本機離線備份
        try {
            await localforage.setItem(`tn_cache_${tripId}`, clean);
        } catch (e) {}

        if (mode === 'firebase' && db) {
            await db.ref(`trips/${tripId}/data`).set(clean);
            await db.ref(`trips/${tripId}/meta`).update({
                title: clean.meta.title,
                subtitle: clean.meta.subtitle,
                currency: clean.meta.currency,
                coverUrl: clean.meta.coverUrl || '',
                updatedAt: clean.meta.updatedAt
            });
            if (user) {
                await db.ref(`userTrips/${user.uid}/${tripId}`).update(summary);
            }
            return true;
        }

        await demoSaveTrip(tripId, clean);
        const idx = await demoGetIndex();
        idx[tripId] = Object.assign({ role: 'owner' }, idx[tripId] || {}, summary);
        await demoSaveIndex(idx);
        return true;
    }

    async function acquireLock(tripId, user) {
        if (mode !== 'firebase' || !db) {
            return { acquired: true, holder: null };
        }
        const lockRef = db.ref(`trips/${tripId}/lock`);
        return new Promise((resolve, reject) => {
            lockRef.transaction(
                (currentLock) => {
                    const now = Date.now();
                    if (
                        !currentLock ||
                        currentLock.deviceId === myDeviceId ||
                        now - (currentLock.timestamp || 0) > LOCK_TIMEOUT_MS
                    ) {
                        return {
                            uid: user.uid,
                            name: user.displayName || '旅人',
                            deviceId: myDeviceId,
                            timestamp: now
                        };
                    }
                    return; // 中止交易，鎖在別人手上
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
        await lockRef.set({
            uid: user.uid,
            name: user.displayName || '旅人',
            deviceId: myDeviceId,
            timestamp: Date.now()
        });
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
    // 🖼️ 免費壓縮圖片存取（存入獨立資料庫節點 + IndexedDB 快取）
    // =====================================================================
    function compressImageFile(file, maxWidth = IMG_MAX_W, quality = IMG_QUALITY) {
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
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, w, h);

                    // 優先 WebP（更小更省免費額度），不支援則退回 JPEG
                    let dataUrl = canvas.toDataURL('image/webp', quality);
                    if (!dataUrl.startsWith('data:image/webp')) {
                        dataUrl = canvas.toDataURL('image/jpeg', quality);
                    }
                    // 若仍超過 180KB，降一檔品質壓縮以符合 DB 安全規則
                    if (dataUrl.length > 180000) {
                        dataUrl = canvas.toDataURL('image/jpeg', 0.45);
                    }
                    if (dataUrl.length > 210000) {
                        const c2 = document.createElement('canvas');
                        c2.width = Math.round(w * 0.7);
                        c2.height = Math.round(h * 0.7);
                        c2.getContext('2d').drawImage(img, 0, 0, c2.width, c2.height);
                        dataUrl = c2.toDataURL('image/jpeg', 0.45);
                    }
                    resolve(dataUrl);
                };
                img.onerror = () => reject(new Error('圖片讀取失敗'));
                img.src = e.target.result;
            };
            reader.onerror = () => reject(new Error('檔案讀取失敗'));
            reader.readAsDataURL(file);
        });
    }

    async function uploadTripImage(tripId, file, currentTotalImages, user) {
        if (currentTotalImages >= MAX_IMAGES) {
            throw new Error(`免費版單趟行程上限為 ${MAX_IMAGES} 張照片，請先刪除不需要的照片再上傳。`);
        }
        const dataUrl = await compressImageFile(file);
        const imgId = window.TripState.genId('img');
        const cacheKey = `${tripId}_${imgId}`;

        if (mode === 'firebase' && db) {
            await db.ref(`tripImages/${tripId}/${imgId}`).set({
                dataUrl,
                createdAt: Date.now(),
                uploadedBy: user ? user.uid : ''
            });
        }
        imageMemoryCache.set(cacheKey, dataUrl);
        try {
            await localforage.setItem(`tn_img_${cacheKey}`, dataUrl);
        } catch (e) {}
        return { imgId, dataUrl };
    }

    async function getTripImage(tripId, imgId, publicImagesMap = null) {
        if (publicImagesMap && publicImagesMap[imgId]) {
            return publicImagesMap[imgId];
        }
        const cacheKey = `${tripId}_${imgId}`;
        if (imageMemoryCache.has(cacheKey)) return imageMemoryCache.get(cacheKey);

        try {
            const cached = await localforage.getItem(`tn_img_${cacheKey}`);
            if (cached) {
                imageMemoryCache.set(cacheKey, cached);
                return cached;
            }
        } catch (e) {}

        if (mode === 'firebase' && db) {
            const snap = await db.ref(`tripImages/${tripId}/${imgId}/dataUrl`).once('value');
            const dataUrl = snap.val();
            if (dataUrl) {
                imageMemoryCache.set(cacheKey, dataUrl);
                try {
                    await localforage.setItem(`tn_img_${cacheKey}`, dataUrl);
                } catch (e) {}
                return dataUrl;
            }
        }
        return null;
    }

    async function deleteTripImage(tripId, imgId) {
        const cacheKey = `${tripId}_${imgId}`;
        imageMemoryCache.delete(cacheKey);
        try {
            await localforage.removeItem(`tn_img_${cacheKey}`);
        } catch (e) {}
        if (mode === 'firebase' && db) {
            await db.ref(`tripImages/${tripId}/${imgId}`).remove().catch(() => {});
        }
    }

    // =====================================================================
    // 🤝 協作邀請 (?invite=TOKEN) 與 唯讀分享 (?view=TOKEN)
    // =====================================================================
    async function createInviteLink(tripId, tripMeta, user) {
        if (mode !== 'firebase' || !db) {
            throw new Error('協作邀請功能需先完成 Firebase 免費設定（詳見 SETUP_GUIDE.md）。');
        }
        const token = window.TripState.genToken(24);
        await db.ref(`invites/${token}`).set({
            tripId,
            title: tripMeta.title || '旅遊行程',
            ownerUid: user.uid,
            ownerName: user.displayName || '旅人',
            active: true,
            createdAt: Date.now()
        });
        const base = window.location.origin + window.location.pathname;
        return `${base}?invite=${token}`;
    }

    async function acceptInvite(token, user) {
        if (mode !== 'firebase' || !db) {
            throw new Error('目前為本機體驗模式，無法加入雲端協作行程。');
        }
        const invSnap = await db.ref(`invites/${token}`).once('value');
        const inv = invSnap.val();
        if (!inv || !inv.active || !inv.tripId) {
            throw new Error('此協作邀請連結無效或已失效。');
        }
        const tripId = inv.tripId;
        // 寫入成員清單（附帶 inviteToken 通過 Firebase 安全規則驗證）
        await db.ref(`trips/${tripId}/members/${user.uid}`).set({
            role: 'editor',
            name: user.displayName || '旅伴',
            email: user.email || '',
            photoURL: user.photoURL || '',
            inviteToken: token,
            joinedAt: Date.now()
        });
        // 讀取行程 meta 加入自己的大廳清單
        const metaSnap = await db.ref(`trips/${tripId}/meta`).once('value');
        const meta = metaSnap.val() || {};
        await db.ref(`userTrips/${user.uid}/${tripId}`).set({
            role: 'editor',
            title: meta.title || inv.title || '協作行程',
            subtitle: meta.subtitle || '',
            currency: meta.currency || 'JPY',
            coverUrl: meta.coverUrl || '',
            updatedAt: meta.updatedAt || Date.now()
        });
        return tripId;
    }

    async function removeMember(tripId, memberUid) {
        if (mode !== 'firebase' || !db) return;
        await db.ref(`trips/${tripId}/members/${memberUid}`).remove();
    }

    async function createPublicShare(tripId, tripData, selectedDayIndexes, user) {
        if (mode !== 'firebase' || !db) {
            throw new Error('公開唯讀分享網址需先完成 Firebase 免費設定（詳見 SETUP_GUIDE.md）。');
        }
        const token = window.TripState.genToken(20);
        const daysToShare =
            selectedDayIndexes && selectedDayIndexes.length
                ? selectedDayIndexes.map((idx) => tripData.days[idx]).filter(Boolean)
                : tripData.days;

        // 僅打包指定天數的圖片，不外洩記帳/待辦/飯店私人資料
        const imgIds = new Set();
        daysToShare.forEach((d) =>
            (d.items || []).forEach((it) => {
                (it.imageIds || []).forEach((id) => imgIds.add(id));
                (it.subs || []).forEach((s) => (s.imageIds || []).forEach((id) => imgIds.add(id)));
            })
        );

        const imagesMap = {};
        for (const id of imgIds) {
            const dataUrl = await getTripImage(tripId, id);
            if (dataUrl) imagesMap[id] = dataUrl;
        }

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
            ownerUid: user ? user.uid : '',
            updatedAt: Date.now(),
            snapshot,
            images: imagesMap
        });

        const base = window.location.origin + window.location.pathname;
        return `${base}?view=${token}`;
    }

    async function loadPublicShare(token) {
        if (mode !== 'firebase' || !db) {
            throw new Error('Firebase 尚未設定，無法載入公開分享連結。');
        }
        const snap = await db.ref(`publicShares/${token}`).once('value');
        const val = snap.val();
        if (!val || !val.snapshot) {
            throw new Error('找不到此分享行程，可能已被刪除或網址不完整。');
        }
        return {
            tripData: window.TripState.normalizeTripData(val.snapshot, val.tripId || 'shared'),
            images: val.images || {}
        };
    }

    return {
        isFirebaseConfigured,
        getMode,
        getDeviceId,
        getCurrentUser,
        init,
        signInWithGoogle,
        enterDemoMode,
        signOut,
        listUserTrips,
        createTrip,
        duplicateTrip,
        deleteOrLeaveTrip,
        subscribeTrip,
        saveTripData,
        acquireLock,
        forceTakeoverLock,
        refreshLock,
        releaseLock,
        verifyLockOwnership,
        uploadTripImage,
        getTripImage,
        deleteTripImage,
        createInviteLink,
        acceptInvite,
        removeMember,
        createPublicShare,
        loadPublicShare,
        MAX_IMAGES
    };
})();
