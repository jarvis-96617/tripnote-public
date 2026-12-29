// =========================================================================
// 🔧 Firebase 設定檔（免費 Spark 方案，免綁信用卡）
// 請依照 SETUP_GUIDE.md 建立一個「全新的 Firebase 專案」，
// 然後將您的 firebaseConfig 貼在下方取代範例值即可正式啟用 Google 登入與雲端同步！
//
// 💡 尚未設定前，APP 會自動提供「本機體驗模式（Demo Mode）」，
//    讓您直接試用所有功能，資料暫存於瀏覽器本機。
// =========================================================================

window.APP_CONFIG = {
    appName: '旅圖 TripNote',
    appTagline: '專為手機打造的免費旅遊行程規劃',

    // 免費資料庫額度保護（壓縮後每張約 40–70 KB）
    MAX_IMAGES_PER_TRIP: 25,
    IMAGE_MAX_WIDTH: 760,
    IMAGE_QUALITY: 0.62,
    MAX_TRIPS_PER_USER: 20,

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
