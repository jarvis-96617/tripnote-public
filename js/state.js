// =========================================================================
// 📦 純 JSON 資料模型、時間演算法、分帳結算、MOZE CSV 解析與舊版備份匯入
// =========================================================================

window.TripState = (function () {
    const COVER_PRESETS = [
        {
            name: '京都古街',
            url: 'https://images.unsplash.com/photo-1493976040374-85c8e12f0c0e?q=80&w=900&auto=format&fit=crop'
        },
        {
            name: '東京夜景',
            url: 'https://images.unsplash.com/photo-1540959733332-eab4deabeeaf?q=80&w=900&auto=format&fit=crop'
        },
        {
            name: '歐洲漫遊',
            url: 'https://images.unsplash.com/photo-1499856871958-5b9627545d1a?q=80&w=900&auto=format&fit=crop'
        },
        {
            name: '海島度假',
            url: 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?q=80&w=900&auto=format&fit=crop'
        },
        {
            name: '山林自然',
            url: 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?q=80&w=900&auto=format&fit=crop'
        },
        {
            name: '極簡霧灰',
            url: ''
        }
    ];

    const TRANSPORT_MODES = ['directions_walk', 'directions_transit', 'directions_car', 'two_wheeler', 'flight'];

    const CURRENCY_PRESETS = ['JPY', 'KRW', 'USD', 'EUR', 'THB', 'HKD', 'SGD', 'GBP', 'AUD', 'VND', 'TWD'];

    function genId(prefix = 'id') {
        const rand = Math.random().toString(36).slice(2, 8);
        return `${prefix}_${Date.now().toString(36)}_${rand}`;
    }

    function genToken(len = 24) {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        const arr = new Uint8Array(len);
        if (window.crypto && window.crypto.getRandomValues) {
            window.crypto.getRandomValues(arr);
        } else {
            for (let i = 0; i < len; i++) arr[i] = Math.floor(Math.random() * 256);
        }
        return Array.from(arr, (b) => chars[b % chars.length]).join('');
    }

    function toArray(val) {
        if (!val) return [];
        if (Array.isArray(val)) return val.filter((v) => v !== null && v !== undefined);
        if (typeof val === 'object') return Object.values(val).filter((v) => v !== null && v !== undefined);
        return [];
    }

    function escHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function isSafeUrl(url) {
        if (typeof url !== 'string') return false;
        const trimmed = url.trim();
        return trimmed.startsWith('https://') || trimmed.startsWith('http://');
    }

    function localISODate(offsetDays = 0) {
        const d = new Date(Date.now() + offsetDays * 86400000);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    function formatShortDate(iso) {
        if (!iso || !iso.includes('-')) return '未定';
        const parts = iso.split('-');
        return parts.length === 3 ? `${parts[1]}/${parts[2]}` : iso;
    }

    // =====================================================================
    // ⏱️ 時間解析與推算引擎
    // =====================================================================
    function parseMins(str) {
        if (typeof str === 'number') return Math.max(0, Math.round(str));
        if (!str) return 0;
        const s = String(str).replace(/\s/g, '').toLowerCase();
        if (s.includes('時') || s.includes('h') || s.includes(':')) {
            const dec = s.match(/(\d+\.\d+)(?:小時|時|h)/);
            if (dec) return Math.round(parseFloat(dec[1]) * 60);
            let h = 0;
            let m = 0;
            const hMatch = s.match(/(\d+)(?:小時|時|h|:)/);
            if (hMatch) h = parseInt(hMatch[1], 10) || 0;
            const mMatch = s.match(/(?:小時|時|h|:)(\d+)/);
            if (mMatch) m = parseInt(mMatch[1], 10) || 0;
            return h * 60 + m;
        }
        const numMatch = s.match(/(\d+)/);
        return numMatch ? parseInt(numMatch[1], 10) : 0;
    }

    function parseSignedMins(str) {
        if (typeof str === 'number') return Math.round(str);
        if (!str) return 0;
        const s = String(str).replace(/\s/g, '');
        const neg = /^(?:隔)?[-−–－負]/.test(s);
        const v = parseMins(s.replace(/^(?:隔)?[-−–－負]/, ''));
        return neg ? -v : v;
    }

    function formatMins(mins) {
        if (isNaN(mins) || mins < 0) mins = 0;
        mins = Math.round(mins);
        if (mins >= 60) {
            const h = Math.floor(mins / 60);
            const m = mins % 60;
            return m > 0 ? `${h}小時${m}分` : `${h}小時`;
        }
        return `${mins}分`;
    }

    function formatSignedMins(mins) {
        if (isNaN(mins)) mins = 0;
        mins = Math.round(mins);
        return mins < 0 ? '-' + formatMins(-mins) : formatMins(mins);
    }

    function hhmmToMins(str, fallback = 480) {
        const m = String(str || '').match(/(\d{1,2}):(\d{2})/);
        if (!m) return fallback;
        return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    }

    function minsToHHMM(mins) {
        const normalized = ((Math.round(mins) % 1440) + 1440) % 1440;
        const h = Math.floor(normalized / 60);
        const m = normalized % 60;
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }

    /**
     * 計算單日每個行程項目的開始、結束、預計抵達與絕對時間（不直接修改原陣列以外的結構）
     */
    function computeDaySchedule(items) {
        const results = [];
        let currentMins = 480;
        items.forEach((item, idx) => {
            if (idx === 0) {
                currentMins = hhmmToMins(item.startTime, 480);
            }
            const absStart = currentMins;
            const dur = Math.max(0, parseMins(item.durationMins));
            const endMins = absStart + dur;
            const travel = Math.max(0, parseMins(item.travelMins));
            const expectedMins = endMins + travel;
            const gap = parseSignedMins(item.gapMins);

            results.push({
                absStart,
                startTime: minsToHHMM(absStart),
                endTime: minsToHHMM(endMins),
                expectedTime: minsToHHMM(expectedMins),
                gapMins: gap,
                isOverlap: idx < items.length - 1 && gap < 0
            });

            currentMins = expectedMins + gap;
        });
        return results;
    }

    /**
     * 使用者手動修改單一行程的開始時間：
     * - 反推前一個行程的 gapMins
     * - 同時調整自己的 gapMins，讓下一個行程維持原本的開始時間不被推移
     */
    function updateItemStartTimeKeepingDownstream(items, index, newHHMM) {
        if (!items || !items[index]) return;
        const before = computeDaySchedule(items);
        let manualMins = hhmmToMins(newHHMM, before[index].absStart);

        if (index === 0) {
            items[0].startTime = minsToHHMM(manualMins);
            if (items.length > 1) {
                const dur = parseMins(items[0].durationMins);
                const travel = parseMins(items[0].travelMins);
                items[0].gapMins = before[1].absStart - (manualMins + dur + travel);
            }
            return;
        }

        // 跨夜判斷
        if (manualMins < before[index].absStart && before[index].absStart - manualMins > 12 * 60) {
            manualMins += 24 * 60;
        }

        const prevBefore = before[index - 1];
        const prevExpected = prevBefore.absStart + parseMins(items[index - 1].durationMins) + parseMins(items[index - 1].travelMins);
        items[index - 1].gapMins = manualMins - prevExpected;
        items[index].startTime = minsToHHMM(manualMins);

        if (index < items.length - 1) {
            const dur = parseMins(items[index].durationMins);
            const travel = parseMins(items[index].travelMins);
            items[index].gapMins = before[index + 1].absStart - (manualMins + dur + travel);
        }
    }

    /**
     * 拖曳排序單日行程：保留每個項目原本的開始時間，重算各段 gapMins（衝突變負數）
     */
    function reorderDayItemsFreezingStarts(items, oldIndex, newIndex) {
        if (oldIndex === newIndex || oldIndex < 0 || newIndex < 0 || oldIndex >= items.length || newIndex >= items.length) {
            return;
        }
        const before = computeDaySchedule(items);
        const startMap = new Map();
        items.forEach((it, idx) => startMap.set(it.id, before[idx].absStart));

        const [moved] = items.splice(oldIndex, 1);
        items.splice(newIndex, 0, moved);

        items[0].startTime = minsToHHMM(startMap.get(items[0].id));
        for (let i = 0; i < items.length - 1; i++) {
            const it = items[i];
            const nextIt = items[i + 1];
            const dur = parseMins(it.durationMins);
            const travel = parseMins(it.travelMins);
            it.gapMins = startMap.get(nextIt.id) - (startMap.get(it.id) + dur + travel);
        }
        if (items.length > 0) {
            items[items.length - 1].gapMins = 0;
        }
    }

    // =====================================================================
    // 🏗️ 建立預設行程 & 範例行程 & 資料正規化
    // =====================================================================
    function createEmptyDay(dayNum, dateLabel = '') {
        return {
            id: genId('day'),
            title: dateLabel ? `Day ${dayNum} - ${dateLabel}` : `Day ${dayNum} - 點此編輯日期`,
            items: []
        };
    }

    function createItineraryItem(overrides = {}) {
        return {
            id: genId('it'),
            completed: false,
            startTime: '10:00',
            durationMins: 60,
            closeStart: '',
            closeEnd: '',
            title: '輸入行程名稱',
            note: '',
            transportMode: 'directions_transit',
            travelMins: 15,
            gapMins: 0,
            links: [],
            imageIds: [],
            subsCollapsed: false,
            subs: [],
            ...overrides
        };
    }

    function createSubItem(overrides = {}) {
        return {
            id: genId('sub'),
            completed: false,
            title: '輸入子地點/店名',
            note: '',
            closeStart: '',
            closeEnd: '',
            links: [],
            imageIds: [],
            ...overrides
        };
    }

    function createTransportItem(overrides = {}) {
        return {
            id: genId('tr'),
            completed: false,
            date: localISODate(0),
            title: '輸入交通工具名稱',
            note: '',
            links: [],
            imageIds: [],
            ...overrides
        };
    }

    function createHotelItem(overrides = {}) {
        return {
            id: genId('ht'),
            header: '新增住宿（日期）',
            name: '輸入飯店名稱',
            note: '入住 15:00 / 退房 11:00',
            links: [],
            imageIds: [],
            ...overrides
        };
    }

    function createSimpleListItem(prefix = 'sh', title = '輸入新項目', overrides = {}) {
        return {
            id: genId(prefix),
            completed: false,
            title,
            note: '',
            links: [],
            imageIds: [],
            ...overrides
        };
    }

    function createBudgetItem(overrides = {}) {
        return {
            id: genId('bg'),
            ts: Date.now(),
            name: '輸入項目',
            payer: '本人',
            split: '平分',
            splitMembers: [],
            currency: 'JPY',
            amount: 0,
            imageIds: [],
            mozeKey: '',
            ...overrides
        };
    }

    function createDefaultTripData({
        title = '我的新旅程',
        subtitle = '點此編輯日期、人數與城市',
        currency = 'JPY',
        coverUrl = COVER_PRESETS[0].url,
        startDate = '',
        dayCount = 3,
        owner = null,
        payers = ['本人', '旅伴']
    } = {}) {
        const days = [];
        for (let i = 0; i < Math.max(1, Math.min(30, dayCount)); i++) {
            let dateStr = '';
            if (startDate) {
                const d = new Date(startDate + 'T00:00:00');
                if (!isNaN(d.getTime())) {
                    d.setDate(d.getDate() + i);
                    dateStr = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
                }
            }
            const day = createEmptyDay(i + 1, dateStr);
            if (i === 0) {
                day.items.push(
                    createItineraryItem({
                        startTime: '09:00',
                        durationMins: 60,
                        title: '出發 / 抵達機場',
                        note: '點擊右上角鎖頭解鎖後即可編輯所有內容',
                        transportMode: 'flight',
                        travelMins: 45
                    })
                );
            }
            days.push(day);
        }

        const now = Date.now();
        return {
            schemaVersion: 2,
            meta: {
                id: genId('trip'),
                title,
                subtitle,
                currency,
                coverUrl,
                privacyPin: '',
                ownerUid: owner ? owner.uid : 'local',
                ownerName: owner ? owner.displayName || '旅人' : '旅人',
                ownerEmail: owner ? owner.email || '' : '',
                createdAt: now,
                updatedAt: now
            },
            days,
            transport: [],
            hotels: [
                createHotelItem({
                    header: '住宿飯店',
                    name: '輸入飯店名稱',
                    note: '入住 15:00 / 退房 11:00'
                })
            ],
            shopping: [],
            budget: {
                payers: payers.length ? payers : ['本人'],
                items: []
            },
            todo: {
                bookings: [
                    createSimpleListItem('bk', '機票與護照確認', { note: '起飛前 24 小時線上報到' })
                ],
                people: [
                    {
                        name: '預設範本',
                        categories: [
                            {
                                id: genId('cat'),
                                name: '證件與隨身重要物品',
                                items: [
                                    { id: genId('td'), completed: false, title: '護照（效期需大於6個月）', luggage: '小包包' },
                                    { id: genId('td'), completed: false, title: '行動電源（限隨身不可託運）', luggage: '背包' },
                                    { id: genId('td'), completed: false, title: '網卡 / eSIM', luggage: '小包包' }
                                ]
                            },
                            {
                                id: genId('cat'),
                                name: '衣物與日用品',
                                items: [
                                    { id: genId('td'), completed: false, title: '換洗衣物與睡衣', luggage: '託運' },
                                    { id: genId('td'), completed: false, title: '常備藥品', luggage: '背包' }
                                ]
                            }
                        ]
                    }
                ]
            }
        };
    }

    function createSampleDemoTrip(owner) {
        const d1 = localISODate(7);
        const d2 = localISODate(8);
        const d3 = localISODate(9);
        const trip = createDefaultTripData({
            title: '2026 東京五天四夜（範例）',
            subtitle: `${formatShortDate(d1)} - ${formatShortDate(localISODate(11))} | 2人同行 | 東京`,
            currency: 'JPY',
            coverUrl: COVER_PRESETS[1].url,
            startDate: d1,
            dayCount: 3,
            owner,
            payers: ['小安', '小宇']
        });

        trip.days[0].title = `Day 1 - ${formatShortDate(d1)} 抵達淺草`;
        trip.days[0].items = [
            createItineraryItem({
                startTime: '13:00',
                durationMins: 60,
                title: '成田機場入境與領取行李',
                note: '領取實體交通卡與 Wi-Fi / eSIM 測試',
                transportMode: 'directions_transit',
                travelMins: 55,
                gapMins: 0
            }),
            createItineraryItem({
                startTime: '14:55',
                durationMins: 30,
                title: '淺草東武飯店 Check-in',
                note: '寄放行李後步行出發',
                transportMode: 'directions_walk',
                travelMins: 8,
                gapMins: 7
            }),
            createItineraryItem({
                startTime: '15:40',
                durationMins: 120,
                closeStart: '09:00',
                closeEnd: '17:00',
                title: '淺草寺與仲見世通',
                note: '雷門拍照、買伴手禮、傍晚看晴空塔夕陽',
                transportMode: 'directions_walk',
                travelMins: 15,
                gapMins: 0,
                links: ['https://www.senso-ji.jp/'],
                subs: [
                    createSubItem({ title: '淺草花月堂 菠蘿麵包', note: '現烤酥脆，賣完為止', closeStart: '10:00', closeEnd: '16:30' }),
                    createSubItem({ title: '隅田公園河岸步道', note: '拍晴空塔倒影最佳位置' })
                ]
            }),
            createItineraryItem({
                startTime: '17:55',
                durationMins: 90,
                closeStart: '11:00',
                closeEnd: '22:00',
                title: '淺草今半 壽喜燒晚餐',
                note: '已預約 18:00 兩人座位',
                transportMode: 'directions_walk',
                travelMins: 10,
                gapMins: 0
            })
        ];

        trip.days[1].title = `Day 2 - ${formatShortDate(d2)} 明治神宮・表參道・澀谷`;
        trip.days[1].items = [
            createItineraryItem({
                startTime: '09:30',
                durationMins: 90,
                closeStart: '06:00',
                closeEnd: '17:30',
                title: '明治神宮',
                note: '早晨森林步道人較少',
                transportMode: 'directions_walk',
                travelMins: 15,
                gapMins: 15
            }),
            createItineraryItem({
                startTime: '11:30',
                durationMins: 150,
                title: '表參道咖啡與逛街',
                note: '午餐＋選物店散步',
                transportMode: 'directions_transit',
                travelMins: 12,
                gapMins: 18,
                subs: [
                    createSubItem({ title: 'Koffee Mameya', note: '手沖咖啡豆專門店' }),
                    createSubItem({ title: 'Number Sugar', note: '手工牛奶糖伴手禮' })
                ]
            }),
            createItineraryItem({
                startTime: '14:30',
                durationMins: 180,
                closeStart: '10:00',
                closeEnd: '22:30',
                title: 'SHIBUYA SKY 展望台',
                note: '記得提前 15 分鐘寄放包包與帽子',
                transportMode: 'directions_transit',
                travelMins: 25,
                gapMins: 0
            })
        ];

        trip.days[2].title = `Day 3 - ${formatShortDate(d3)} 築地市場・銀座`;
        trip.days[2].items = [
            createItineraryItem({
                startTime: '08:30',
                durationMins: 120,
                closeStart: '07:00',
                closeEnd: '14:00',
                title: '築地場外市場早餐',
                note: '玉子燒、海鮮丼、草莓大福',
                transportMode: 'directions_walk',
                travelMins: 15,
                gapMins: 0
            })
        ];

        trip.transport = [
            createTransportItem({ date: d1, title: 'Skyliner 成田機場 → 上野', note: '每 20 分鐘一班，車程約 41 分鐘', links: ['https://www.keisei.co.jp/keisei/tetudou/skyliner/tc/'] }),
            createTransportItem({ date: d2, title: '東京地鐵 48 小時券', note: '搭超過 4 趟就回本' })
        ];

        trip.hotels = [
            createHotelItem({
                header: `${formatShortDate(d1)} - ${formatShortDate(d3)} 淺草住宿`,
                name: '淺草東武飯店 Asakusa Tobu Hotel',
                note: '入住 14:00 / 退房 11:00｜訂房編號 #DEMO-8821'
            })
        ];

        trip.shopping = [
            createSimpleListItem('sh', 'EVE 止痛藥 / 合利他命', { note: '松本清比價（記得帶護照免稅）' }),
            createSimpleListItem('sh', 'NY Perfect Cheese 起司脆餅', { note: '東京車站早上較好買' })
        ];

        trip.budget = {
            payers: ['小安', '小宇'],
            items: [
                createBudgetItem({ ts: Date.now() - 86400000 * 2, name: '來回機票（兩人）', payer: '小安', split: '平分', currency: 'TWD', amount: 24800 }),
                createBudgetItem({ ts: Date.now() - 86400000, name: '淺草飯店 4 晚', payer: '小宇', split: '平分', currency: 'JPY', amount: 76000 }),
                createBudgetItem({ ts: Date.now() - 3600000 * 4, name: 'SHIBUYA SKY 門票', payer: '小安', split: '平分', currency: 'JPY', amount: 5000 }),
                createBudgetItem({ ts: Date.now() - 3600000, name: '個人藥妝採買', payer: '小宇', split: '個人', currency: 'JPY', amount: 8500 })
            ]
        };

        return trip;
    }

    function normalizeTripData(raw, fallbackId = '') {
        const base = createDefaultTripData();
        if (!raw || typeof raw !== 'object') return base;

        const meta = Object.assign({}, base.meta, raw.meta || {});
        if (fallbackId && !meta.id) meta.id = fallbackId;

        const days = toArray(raw.days).map((d, idx) => ({
            id: d.id || genId('day'),
            title: String(d.title || `Day ${idx + 1}`),
            items: toArray(d.items).map((it) => ({
                id: it.id || genId('it'),
                completed: !!it.completed,
                startTime: String(it.startTime || '10:00'),
                durationMins: parseMins(it.durationMins),
                closeStart: String(it.closeStart || ''),
                closeEnd: String(it.closeEnd || ''),
                title: String(it.title || ''),
                note: String(it.note || ''),
                transportMode: TRANSPORT_MODES.includes(it.transportMode) ? it.transportMode : 'directions_transit',
                travelMins: parseMins(it.travelMins),
                gapMins: parseSignedMins(it.gapMins),
                links: toArray(it.links).filter(isSafeUrl),
                imageIds: toArray(it.imageIds).map(String),
                subsCollapsed: !!it.subsCollapsed,
                subs: toArray(it.subs).map((sub) => ({
                    id: sub.id || genId('sub'),
                    completed: !!sub.completed,
                    title: String(sub.title || ''),
                    note: String(sub.note || ''),
                    closeStart: String(sub.closeStart || ''),
                    closeEnd: String(sub.closeEnd || ''),
                    links: toArray(sub.links).filter(isSafeUrl),
                    imageIds: toArray(sub.imageIds).map(String)
                }))
            }))
        }));

        const transport = toArray(raw.transport).map((t) => ({
            id: t.id || genId('tr'),
            completed: !!t.completed,
            date: String(t.date || ''),
            title: String(t.title || ''),
            note: String(t.note || ''),
            links: toArray(t.links).filter(isSafeUrl),
            imageIds: toArray(t.imageIds).map(String)
        }));

        const hotels = toArray(raw.hotels).map((h) => ({
            id: h.id || genId('ht'),
            header: String(h.header || '住宿'),
            name: String(h.name || ''),
            note: String(h.note || ''),
            links: toArray(h.links).filter(isSafeUrl),
            imageIds: toArray(h.imageIds).map(String)
        }));

        const shopping = toArray(raw.shopping).map((s) => ({
            id: s.id || genId('sh'),
            completed: !!s.completed,
            title: String(s.title || ''),
            note: String(s.note || ''),
            links: toArray(s.links).filter(isSafeUrl),
            imageIds: toArray(s.imageIds).map(String)
        }));

        const rawBudget = raw.budget || {};
        const payers = toArray(rawBudget.payers).map(String).filter(Boolean);
        const budgetItems = toArray(rawBudget.items).map((b) => ({
            id: b.id || genId('bg'),
            ts: Number(b.ts) || Date.now(),
            name: String(b.name || ''),
            payer: String(b.payer || payers[0] || '本人'),
            split: b.split === '個人' ? '個人' : b.split === '指定' ? '指定' : '平分',
            splitMembers: toArray(b.splitMembers).map(String).filter(Boolean),
            currency: String(b.currency || meta.currency || 'JPY'),
            amount: Number(b.amount) || 0,
            imageIds: toArray(b.imageIds).map(String),
            mozeKey: String(b.mozeKey || '')
        }));

        const rawTodo = raw.todo || {};
        const bookings = toArray(rawTodo.bookings).map((bk) => ({
            id: bk.id || genId('bk'),
            completed: !!bk.completed,
            title: String(bk.title || ''),
            note: String(bk.note || ''),
            links: toArray(bk.links).filter(isSafeUrl),
            imageIds: toArray(bk.imageIds).map(String)
        }));

        let people = toArray(rawTodo.people).map((p) => ({
            name: String(p.name || '預設範本'),
            categories: toArray(p.categories).map((c) => ({
                id: c.id || genId('cat'),
                name: String(c.name || '未分類'),
                items: toArray(c.items).map((ti) => ({
                    id: ti.id || genId('td'),
                    completed: !!ti.completed,
                    title: String(ti.title || ''),
                    luggage: ['背包', '小包包', '託運'].includes(ti.luggage) ? ti.luggage : '背包'
                }))
            }))
        }));

        if (people.length === 0) people = base.todo.people;

        return {
            schemaVersion: 2,
            meta,
            days: days.length ? days : [createEmptyDay(1)],
            transport,
            hotels,
            shopping,
            budget: {
                payers: payers.length ? payers : ['本人'],
                items: budgetItems
            },
            todo: {
                bookings,
                people
            }
        };
    }

    // =====================================================================
    // 💰 進階多人分帳計算引擎（支援：全員平分 / 個人 / 指定部分人平分 / 代墊）
    // =====================================================================
    function calculateBudgetSummary(budget, allRatesToTWD) {
        const payers = budget.payers || [];
        const items = budget.items || [];
        let totalTWD = 0;
        let sharedTotalTWD = 0;
        const netBalance = {}; // >0 表示別人欠他；<0 表示他欠別人
        const stats = {};

        payers.forEach((p) => {
            netBalance[p] = 0;
            stats[p] = { paid: 0, share: 0, personal: 0 };
        });

        items.forEach((row) => {
            const curr = row.currency || 'TWD';
            const rate = curr === 'TWD' ? 1 : (allRatesToTWD[curr] || 1);
            const twd = (Number(row.amount) || 0) * rate;
            if (!twd) return;
            totalTWD += twd;

            if (stats[row.payer]) {
                stats[row.payer].paid += twd;
            }

            if (row.split === '個人') {
                if (stats[row.payer]) stats[row.payer].personal += twd;
                return;
            }

            // 決定此筆消費的分攤對象
            let participants = payers;
            if (row.split === '指定') {
                const valid = (row.splitMembers || []).filter((m) => payers.includes(m));
                if (valid.length > 0) participants = valid;
            }
            if (participants.length === 0) return;

            sharedTotalTWD += twd;
            const perHead = twd / participants.length;

            // 付款人先墊付全額，參與分攤者各自負擔 perHead
            if (netBalance[row.payer] !== undefined) {
                netBalance[row.payer] += twd;
            }
            participants.forEach((m) => {
                if (netBalance[m] !== undefined) netBalance[m] -= perHead;
                if (stats[m]) {
                    if (participants.length === 1 && m !== row.payer) {
                        // 幫特定旅伴 100% 代墊
                        stats[m].personal += perHead;
                    } else {
                        stats[m].share += perHead;
                    }
                }
            });
        });

        const avgShared = payers.length ? sharedTotalTWD / payers.length : 0;
        const perPerson = payers.map((name) => ({
            name,
            share: stats[name].share,
            personal: stats[name].personal,
            paid: stats[name].paid,
            total: stats[name].share + stats[name].personal
        }));

        const debtors = [];
        const creditors = [];
        payers.forEach((p) => {
            const diff = netBalance[p];
            if (diff > 1) creditors.push({ name: p, amount: diff });
            else if (diff < -1) debtors.push({ name: p, amount: -diff });
        });
        debtors.sort((a, b) => b.amount - a.amount);
        creditors.sort((a, b) => b.amount - a.amount);

        const settlements = [];
        let i = 0;
        let j = 0;
        while (i < debtors.length && j < creditors.length) {
            const settle = Math.min(debtors[i].amount, creditors[j].amount);
            settlements.push({ from: debtors[i].name, to: creditors[j].name, amount: settle });
            debtors[i].amount -= settle;
            creditors[j].amount -= settle;
            if (debtors[i].amount < 1) i++;
            if (creditors[j].amount < 1) j++;
        }

        return { totalTWD, sharedTotalTWD, avgShared, perPerson, settlements };
    }

    // =====================================================================
    // 📥 MOZE CSV 解析器（完整延續原版邏輯）
    // =====================================================================
    function parseCSV(text) {
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        const rows = [];
        let row = [];
        let cur = '';
        let inQ = false;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (inQ) {
                if (ch === '"') {
                    if (text[i + 1] === '"') {
                        cur += '"';
                        i++;
                    } else {
                        inQ = false;
                    }
                } else cur += ch;
            } else if (ch === '"') inQ = true;
            else if (ch === ',') {
                row.push(cur);
                cur = '';
            } else if (ch === '\n' || ch === '\r') {
                if (ch === '\r' && text[i + 1] === '\n') i++;
                row.push(cur);
                cur = '';
                if (row.some((c) => c.trim() !== '')) rows.push(row);
                row = [];
            } else cur += ch;
        }
        row.push(cur);
        if (row.some((c) => c.trim() !== '')) rows.push(row);
        return rows;
    }

    function decodeCsvBuffer(buf) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(buf);
        } catch (e) {
            try {
                return new TextDecoder('big5').decode(buf);
            } catch (e2) {
                return new TextDecoder('utf-8').decode(buf);
            }
        }
    }

    function normalizeMozeCurrency(c) {
        const s = (c || '').trim().toUpperCase();
        const map = { 'NT$': 'TWD', NTD: 'TWD', '新台幣': 'TWD', '台幣': 'TWD', '日圓': 'JPY', '日幣': 'JPY', '¥': 'JPY', YEN: 'JPY' };
        return map[s] || s || 'TWD';
    }

    function parseMozeBuffer(arrayBuffer, currentTravelCurrency, allRatesToTWD) {
        const rows = parseCSV(decodeCsvBuffer(arrayBuffer));
        if (rows.length < 2) throw new Error('CSV 內容是空的');
        const head = rows[0].map((h) => h.trim());
        const col = (...names) => {
            for (const n of names) {
                const idx = head.indexOf(n);
                if (idx >= 0) return idx;
            }
            return -1;
        };
        const C = {
            date: col('日期', 'Date'),
            time: col('時間', 'Time'),
            type: col('記錄類型', '類型', 'Type'),
            amount: col('金額', 'Amount'),
            curr: col('幣種', 'Currency'),
            name: col('名稱', '項目', 'Name'),
            payer: col('付款人', 'Payer'),
            shop: col('商家', 'Merchant'),
            main: col('主類別', 'Category'),
            sub: col('子類別', 'Subcategory'),
            project: col('專案', 'Project'),
            desc: col('描述', 'Description', '備註'),
            tags: col('標籤', 'Tags'),
            who: col('對象', 'Payee'),
            account: col('帳戶', 'Account')
        };
        if (C.date < 0 || C.amount < 0) {
            throw new Error('找不到「日期」或「金額」欄位，這看起來不是 MOZE 匯出的 CSV。');
        }
        const get = (r, i) => (i >= 0 && r[i] !== undefined ? r[i].trim() : '');
        const items = [];

        rows.slice(1).forEach((r) => {
            const type = get(r, C.type);
            if (C.type >= 0 && !/支出|expense/i.test(type)) return;
            const dm = get(r, C.date).match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
            if (!dm) return;
            const tm = get(r, C.time).match(/(\d{1,2}):(\d{2})/);
            const ts = new Date(+dm[1], +dm[2] - 1, +dm[3], tm ? +tm[1] : 12, tm ? +tm[2] : 0).getTime();
            let amt = Math.abs(parseFloat(get(r, C.amount).replace(/,/g, '')) || 0);
            if (!amt) return;
            let curr = normalizeMozeCurrency(get(r, C.curr));
            const firstLine = (t) => (t.split(/\r?\n/).map((x) => x.trim()).find((x) => x) || '').slice(0, 40);
            let descLine = firstLine(get(r, C.desc));
            if (/^[◎●○■]/.test(descLine)) descLine = '';
            const name = firstLine(get(r, C.name)) || descLine || get(r, C.shop) || get(r, C.sub) || get(r, C.main) || '未命名';
            const hint = [get(r, C.tags), get(r, C.desc), get(r, C.who)].join(' ');
            const account = get(r, C.account) || '(未指定帳戶)';
            const payerCol = get(r, C.payer);
            let note = '';
            if (curr !== 'TWD' && curr !== currentTravelCurrency) {
                if (allRatesToTWD[curr]) {
                    amt = Math.round(amt * allRatesToTWD[curr]);
                    note = `${curr}已換算`;
                    curr = 'TWD';
                } else {
                    note = `不支援幣別 ${curr}`;
                }
            }
            items.push({
                ts,
                name,
                amt,
                curr,
                account,
                payerCol,
                project: get(r, C.project),
                note,
                hint,
                key: `${ts}|${amt}|${curr}|${name}`,
                payer: '',
                split: '平分',
                unsupported: note.startsWith('不支援'),
                checked: true,
                dup: false
            });
        });

        items.sort((a, b) => b.ts - a.ts);
        return items;
    }

    // =====================================================================
    // 🔄 匯入舊版 2026-japan-app 備份檔（自動轉換成安全純 JSON）
    // =====================================================================
    function importFromBackupJson(jsonText, owner) {
        const parsed = JSON.parse(jsonText);
        // 1. 新版純 JSON 備份
        if (parsed && parsed.schemaVersion === 2 && parsed.meta) {
            const normalized = normalizeTripData(parsed);
            normalized.meta.id = genId('trip');
            normalized.meta.ownerUid = owner ? owner.uid : 'local';
            normalized.meta.ownerName = owner ? owner.displayName || '旅人' : '旅人';
            normalized.meta.ownerEmail = owner ? owner.email || '' : '';
            normalized.meta.updatedAt = Date.now();
            normalized.meta.createdAt = Date.now();
            return normalized;
        }

        // 2. 舊版 2026-japan-app（LZString 壓縮 HTML，支援備份檔或 Firebase tripData）自動轉換
        const compressedStr =
            (parsed && parsed.isCompressed && parsed.data) ||
            (parsed && parsed.compressedData) ||
            '';
        if (compressedStr && typeof LZString !== 'undefined') {
            const decompressed = JSON.parse(LZString.decompressFromUTF16(compressedStr));
            const parser = new DOMParser();
            const doc = parser.parseFromString(`<div>${decompressed.html || ''}</div>`, 'text/html');
            const heroDoc = parser.parseFromString(`<div>${decompressed.heroHtml || ''}</div>`, 'text/html');

            const title = (heroDoc.querySelector('h1')?.textContent || '匯入的旅程').trim();
            const subtitle = (heroDoc.querySelector('p')?.textContent || '').trim();
            const trip = createDefaultTripData({ title, subtitle, owner, dayCount: 1 });
            trip.days = [];

            const extractScopedLinks = (el, directOnly = false) => {
                const selector = directOnly
                    ? ':scope > .right-action-group .action-box[data-href]'
                    : '.action-box[data-href]';
                return Array.from(el.querySelectorAll(selector))
                    .map((b) => b.getAttribute('data-href'))
                    .filter(isSafeUrl);
            };
            const extractScopedImages = (el, directOnly = false) => {
                const selector = directOnly
                    ? ':scope > .right-action-group .photo-album-container img, :scope > .right-action-group .photo-box img'
                    : '.photo-album-container img, .photo-box img, .receipt-thumb-wrap img';
                return Array.from(el.querySelectorAll(selector))
                    .map((img) => img.getAttribute('data-original-src') || img.getAttribute('src') || '')
                    .filter((src) => isSafeUrl(src) && !src.startsWith('data:image/svg'));
            };

            doc.querySelectorAll('#itinerary-days-container .day-card').forEach((card, idx) => {
                const dayTitle = (card.querySelector('.section-title')?.textContent || `Day ${idx + 1}`).trim();
                const dayItems = [];
                card.querySelectorAll(':scope > .timeline-item').forEach((el) => {
                    const startTime = (el.querySelector('.start-time')?.textContent || '10:00').trim();
                    const dur = parseMins(el.querySelector('.duration')?.textContent || '60');
                    const travel = parseMins(el.querySelector('.travel-time')?.textContent || '15');
                    const gap = parseSignedMins(el.querySelector('.gap-mins')?.textContent || '0');
                    const closeStart = el.querySelector(':scope > .time-column .close-time-start')?.getAttribute('value') || '';
                    const closeEnd = el.querySelector(':scope > .time-column .close-time-end')?.getAttribute('value') || '';
                    const name = (el.querySelector('.item-name-target')?.textContent || '').trim();
                    const note = (el.querySelector('.content-box > .item-note')?.textContent || '').trim();
                    const mode = (el.querySelector('.transport-icon')?.textContent || 'directions_transit').trim();
                    const subs = Array.from(el.querySelectorAll('.sub-item')).map((sub) => ({
                        id: genId('sub'),
                        completed: sub.classList.contains('completed'),
                        title: (sub.querySelector('.sub-item-title')?.textContent || '').trim(),
                        note: (sub.querySelector('.sub-item-note')?.textContent || '').trim(),
                        closeStart: sub.querySelector('.close-time-start')?.getAttribute('value') || '',
                        closeEnd: sub.querySelector('.close-time-end')?.getAttribute('value') || '',
                        links: extractScopedLinks(sub, false),
                        imageIds: extractScopedImages(sub, false)
                    }));
                    dayItems.push(
                        createItineraryItem({
                            completed: el.classList.contains('completed'),
                            startTime,
                            durationMins: dur,
                            closeStart,
                            closeEnd,
                            title: name,
                            note,
                            transportMode: TRANSPORT_MODES.includes(mode) ? mode : 'directions_transit',
                            travelMins: travel,
                            gapMins: gap,
                            links: extractScopedLinks(el, true),
                            imageIds: extractScopedImages(el, true),
                            subs
                        })
                    );
                });
                trip.days.push({ id: genId('day'), title: dayTitle, items: dayItems });
            });
            if (!trip.days.length) trip.days.push(createEmptyDay(1));

            trip.transport = Array.from(doc.querySelectorAll('#transport-text-list .timeline-item')).map((el) =>
                createTransportItem({
                    completed: el.classList.contains('completed'),
                    date: el.querySelector('.transport-date-input')?.getAttribute('value') || '',
                    title: (el.querySelector('.item-name-target')?.textContent || '').trim(),
                    note: (el.querySelector('.item-note')?.textContent || '').trim(),
                    links: extractScopedLinks(el, false),
                    imageIds: extractScopedImages(el, false)
                })
            );

            trip.hotels = Array.from(doc.querySelectorAll('#hotel-cards-container .hotel-card')).map((el) =>
                createHotelItem({
                    header: (el.querySelector('.section-title')?.textContent || '住宿').replace('bed', '').trim(),
                    name: (el.querySelector('.item-name-target')?.textContent || '').trim(),
                    note: (el.querySelector('.item-note')?.textContent || '').trim(),
                    links: extractScopedLinks(el, false),
                    imageIds: extractScopedImages(el, false)
                })
            );

            trip.shopping = Array.from(doc.querySelectorAll('#shopping-list .timeline-item')).map((el) =>
                createSimpleListItem('sh', (el.querySelector('.item-name-target')?.textContent || '').trim(), {
                    completed: el.classList.contains('completed'),
                    note: (el.querySelector('.item-note')?.textContent || '').trim(),
                    links: extractScopedLinks(el, false),
                    imageIds: extractScopedImages(el, false)
                })
            );

            if (Array.isArray(decompressed.payersData) && decompressed.payersData.length) {
                trip.budget.payers = decompressed.payersData.map(String);
            }
            trip.budget.items = Array.from(doc.querySelectorAll('#budget-tbody tr')).map((tr) => {
                const ts = parseInt(tr.getAttribute('data-ts'), 10) || Date.now();
                const name = tr.querySelector('td:nth-child(2) input')?.getAttribute('value') || '項目';
                const payer = tr.querySelector('.payer-select option[selected]')?.getAttribute('value') || trip.budget.payers[0] || '本人';
                const split = tr.querySelector('.split-select option[selected]')?.getAttribute('value') || '平分';
                const currency = tr.querySelector('.curr-select option[selected]')?.getAttribute('value') || 'JPY';
                const amtStr = tr.querySelector('.amount-input')?.getAttribute('value') || '0';
                const amount = parseFloat(amtStr.replace(/,/g, '')) || 0;
                const imageIds = extractScopedImages(tr, false);
                return createBudgetItem({ ts, name, payer, split, currency, amount, imageIds });
            });

            trip.todo.bookings = Array.from(doc.querySelectorAll('#booking-list .timeline-item')).map((el) =>
                createSimpleListItem('bk', (el.querySelector('.item-name-target')?.textContent || '').trim(), {
                    completed: el.classList.contains('completed'),
                    note: (el.querySelector('.item-note')?.textContent || '').trim(),
                    links: extractScopedLinks(el, false),
                    imageIds: extractScopedImages(el, false)
                })
            );

            const people = [];
            doc.querySelectorAll('#person-todo-container .person-todo-list').forEach((listEl) => {
                const pName = listEl.getAttribute('data-person') || '預設範本';
                const cats = [];
                let currentCat = null;
                Array.from(listEl.children).forEach((child) => {
                    if (child.classList.contains('todo-category-header')) {
                        currentCat = {
                            id: genId('cat'),
                            name: (child.querySelector('.editable')?.textContent || '分類').trim(),
                            items: []
                        };
                        cats.push(currentCat);
                    } else if (child.classList.contains('timeline-item')) {
                        if (!currentCat) {
                            currentCat = { id: genId('cat'), name: '待辦項目', items: [] };
                            cats.push(currentCat);
                        }
                        currentCat.items.push({
                            id: genId('td'),
                            completed: child.classList.contains('completed'),
                            title: (child.querySelector('.item-title')?.textContent || '').trim(),
                            luggage: child.querySelector('.luggage-select option[selected]')?.getAttribute('value') || '背包'
                        });
                    }
                });
                people.push({ name: pName, categories: cats });
            });
            if (people.length) trip.todo.people = people;

            return normalizeTripData(trip);
        }

        throw new Error('不支援的備份檔格式');
    }

    // 收集行程中所有被引用的圖片 ID
    function collectAllImageIds(trip) {
        const ids = new Set();
        (trip.days || []).forEach((d) =>
            (d.items || []).forEach((it) => {
                (it.imageIds || []).forEach((id) => ids.add(id));
                (it.subs || []).forEach((sub) => (sub.imageIds || []).forEach((id) => ids.add(id)));
            })
        );
        (trip.transport || []).forEach((t) => (t.imageIds || []).forEach((id) => ids.add(id)));
        (trip.hotels || []).forEach((h) => (h.imageIds || []).forEach((id) => ids.add(id)));
        (trip.shopping || []).forEach((s) => (s.imageIds || []).forEach((id) => ids.add(id)));
        (trip.budget?.items || []).forEach((b) => (b.imageIds || []).forEach((id) => ids.add(id)));
        (trip.todo?.bookings || []).forEach((bk) => (bk.imageIds || []).forEach((id) => ids.add(id)));
        return Array.from(ids);
    }

    return {
        COVER_PRESETS,
        TRANSPORT_MODES,
        CURRENCY_PRESETS,
        genId,
        genToken,
        toArray,
        escHtml,
        isSafeUrl,
        localISODate,
        formatShortDate,
        parseMins,
        parseSignedMins,
        formatMins,
        formatSignedMins,
        hhmmToMins,
        minsToHHMM,
        computeDaySchedule,
        updateItemStartTimeKeepingDownstream,
        reorderDayItemsFreezingStarts,
        createEmptyDay,
        createItineraryItem,
        createSubItem,
        createTransportItem,
        createHotelItem,
        createSimpleListItem,
        createBudgetItem,
        createDefaultTripData,
        createSampleDemoTrip,
        normalizeTripData,
        calculateBudgetSummary,
        parseMozeBuffer,
        importFromBackupJson,
        collectAllImageIds
    };
})();
