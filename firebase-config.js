// =========================================================================
// 🔧 Firebase 設定檔（免費 Spark 方案，免綁信用卡）
// 照片採用使用者本人的 Google Drive (drive.file) 儲存，零佔用 Firebase 免費額度！
// =========================================================================

window.APP_CONFIG = {
    appName: '行序 TabiKaro',
    appTagline: '專為手機與電腦打造的免費旅遊行程規劃',

    // 圖片壓縮參數（存入使用者自己的 Google Drive，清晰且省空間）
    IMAGE_MAX_WIDTH: 1200,
    IMAGE_QUALITY: 0.78,

    // 每帳號免費行程上限 & 協作邀請預設有效天數
    MAX_TRIPS_PER_USER: 15,
    INVITE_EXPIRE_DAYS: 7,

    // ✅ 全新獨立 Firebase Spark 免費專案（tripnote-public，與舊的 keihan-2026 完全隔離）
    firebaseConfig: {
        apiKey: "AIzaSyDHc19CEjhyV4RxXOUNQesfkjDJa9WPdNE",
        authDomain: "tripnote-public.firebaseapp.com",
        databaseURL: "https://tripnote-public-default-rtdb.asia-southeast1.firebasedatabase.app",
        projectId: "tripnote-public",
        storageBucket: "tripnote-public.firebasestorage.app",
        messagingSenderId: "857396220882",
        appId: "1:857396220882:web:13dd5d8a46acdb030f6e0b"
    }
};
