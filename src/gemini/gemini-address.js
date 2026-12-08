'use strict';

// Country defaults and regional billing address generator for Gemini upstream checkout.
const DEFAULT_COUNTRIES = Object.freeze([
    { code: 'JP', name: '日本', enName: 'Japan', flag: '🇯🇵', currency: 'JPY', proxy: '', enabled: true, sortOrder: 10, note: '日区常用，稳定性高' },
    { code: 'US', name: '美国', enName: 'United States', flag: '🇺🇸', currency: 'USD', proxy: '', enabled: true, sortOrder: 20, note: '美区标准节点' },
    { code: 'HK', name: '中国香港', enName: 'Hong Kong', flag: '🇭🇰', currency: 'HKD', proxy: '', enabled: true, sortOrder: 30, note: '港区节点' },
    { code: 'TW', name: '中国台湾', enName: 'Taiwan', flag: '🇹🇼', currency: 'TWD', proxy: '', enabled: true, sortOrder: 40, note: '台区节点' },
    { code: 'TR', name: '土耳其', enName: 'Turkey', flag: '🇹🇷', currency: 'TRY', proxy: '', enabled: true, sortOrder: 50, note: '低价区，建议配 TR 出口代理' },
    { code: 'ID', name: '印度尼西亚', enName: 'Indonesia', flag: '🇮🇩', currency: 'IDR', proxy: '', enabled: true, sortOrder: 60, note: '低价区，建议配 ID 出口代理' },
    { code: 'IN', name: '印度', enName: 'India', flag: '🇮🇳', currency: 'INR', proxy: '', enabled: true, sortOrder: 70, note: '低价区' },
    { code: 'PH', name: '菲律宾', enName: 'Philippines', flag: '🇵🇭', currency: 'PHP', proxy: '', enabled: false, sortOrder: 80, note: '' },
    { code: 'BD', name: '孟加拉国', enName: 'Bangladesh', flag: '🇧🇩', currency: 'BDT', proxy: '', enabled: false, sortOrder: 90, note: '' },
    { code: 'EG', name: '埃及', enName: 'Egypt', flag: '🇪🇬', currency: 'EGP', proxy: '', enabled: false, sortOrder: 100, note: '' },
    { code: 'BO', name: '玻利维亚', enName: 'Bolivia', flag: '🇧🇴', currency: 'BOB', proxy: '', enabled: false, sortOrder: 110, note: '' }
]);

const FIRST_NAMES = ['ALEX', 'JAMES', 'KENJI', 'DAVID', 'MICHAEL', 'DANIEL', 'LIN', 'WEI', 'HANA', 'SOPHIA', 'CHRIS', 'ERIC'];
const LAST_NAMES = ['TANAKA', 'SMITH', 'JOHNSON', 'SATO', 'CHEN', 'WANG', 'MILLER', 'TAYLOR', 'WATANABE', 'BROWN', 'LEE', 'WILSON'];

function rand(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pick(list) {
    return list[Math.floor(Math.random() * list.length)];
}

const POOLS = {
    JP: {
        regions: [
            ['東京都', '100-0001', '千代田区'],
            ['大阪府', '530-0001', '大阪市北区'],
            ['北海道', '060-0001', '札幌市中央区'],
            ['愛知県', '460-0001', '名古屋市中区'],
            ['福岡県', '810-0001', '福岡市中央区'],
            ['神奈川県', '220-0011', '横浜市西区']
        ],
        build: (region, postal, ward) => ({
            address1: `${ward}${rand(1, 20)}-${rand(1, 20)}-${rand(1, 20)}`,
            city: ward,
            region,
            postal,
            phone: `+81-${rand(1, 9)}0-${rand(1000, 9999)}-${rand(1000, 9999)}`
        })
    },
    US: {
        // Tax-free US states (OR / DE / MT / NH / AK) to avoid sales tax surcharges.
        regions: [
            ['OR', '97205', 'Portland'],
            ['OR', '97209', 'Portland'],
            ['OR', '97301', 'Salem'],
            ['OR', '97401', 'Eugene'],
            ['DE', '19801', 'Wilmington'],
            ['DE', '19711', 'Newark'],
            ['DE', '19901', 'Dover'],
            ['MT', '59101', 'Billings'],
            ['MT', '59715', 'Bozeman'],
            ['NH', '03101', 'Manchester'],
            ['NH', '03060', 'Nashua'],
            ['AK', '99501', 'Anchorage']
        ],
        build: (region, postal, city) => {
            const areaCodes = { OR: '503', DE: '302', MT: '406', NH: '603', AK: '907' };
            const area = areaCodes[region] || '503';
            return {
                address1: `${rand(100, 8999)} ${pick(['Main', 'Oak', 'Pine', 'Maple', 'Cedar', 'Couch'])} ${pick(['St', 'Ave', 'Blvd', 'Dr'])}`,
                city,
                region,
                postal,
                phone: `+1-${area}-${rand(200, 999)}-${rand(1000, 9999)}`
            };
        }
    },
    HK: {
        regions: [
            ['Hong Kong', '999077', 'Central'],
            ['Kowloon', '999077', 'Mong Kok'],
            ['New Territories', '999077', 'Sha Tin'],
            ['Hong Kong', '999077', 'Causeway Bay']
        ],
        build: (region, postal, district) => ({
            address1: `Flat ${String.fromCharCode(65 + rand(0, 25))}, ${rand(1, 200)} ${district} Road`,
            city: district,
            region,
            postal,
            phone: `+852-${rand(2000, 9999)}-${rand(1000, 9999)}`
        })
    },
    TW: {
        regions: [
            ['台北市', '100', '中正區'],
            ['新北市', '220', '板橋區'],
            ['台中市', '400', '中區'],
            ['高雄市', '800', '新興區']
        ],
        build: (region, postal, district) => ({
            address1: `${district}${pick(['中山', '忠孝', '民生', '信義'])}路${rand(1, 300)}號`,
            city: district,
            region,
            postal,
            phone: `+886-9${rand(10, 99)}-${rand(100, 999)}-${rand(100, 999)}`
        })
    },
    TR: {
        regions: [
            ['İstanbul', '34000', 'İstanbul'],
            ['Ankara', '06000', 'Ankara'],
            ['İzmir', '35000', 'İzmir'],
            ['Antalya', '07000', 'Antalya']
        ],
        build: (region, postal, city) => ({
            address1: `${pick(['Atatürk', 'Cumhuriyet', 'İnönü', 'Barbaros'])} Cad. No: ${rand(1, 200)}`,
            city,
            region,
            postal,
            phone: `+90-5${rand(10, 99)}-${rand(100, 999)}-${rand(1000, 9999)}`
        })
    },
    ID: {
        regions: [
            ['DKI Jakarta', '10110', 'Jakarta Pusat'],
            ['Jawa Barat', '40111', 'Bandung'],
            ['Jawa Timur', '60111', 'Surabaya'],
            ['Bali', '80225', 'Denpasar']
        ],
        build: (region, postal, city) => ({
            address1: `Jl. ${pick(['Sudirman', 'Thamrin', 'Gatot Subroto', 'Merdeka'])} No. ${rand(1, 200)}`,
            city,
            region,
            postal,
            phone: `+62-8${rand(100, 999)}-${rand(1000, 9999)}-${rand(1000, 9999)}`
        })
    },
    IN: {
        regions: [
            ['Maharashtra', '400001', 'Mumbai'],
            ['Delhi', '110001', 'New Delhi'],
            ['Karnataka', '560001', 'Bengaluru'],
            ['Tamil Nadu', '600001', 'Chennai']
        ],
        build: (region, postal, city) => ({
            address1: `${rand(1, 300)}, ${pick(['MG', 'Brigade', 'Linking', 'Park'])} Road`,
            city,
            region,
            postal,
            phone: `+91-9${rand(100000000, 999999999)}`
        })
    },
    PH: {
        regions: [
            ['Metro Manila', '1000', 'Manila'],
            ['Metro Manila', '1200', 'Makati'],
            ['Cebu', '6000', 'Cebu City']
        ],
        build: (region, postal, city) => ({
            address1: `${rand(1, 300)} ${pick(['Ayala', 'Roxas', 'Osmeña', 'Mabini'])} Ave`,
            city,
            region,
            postal,
            phone: `+63-9${rand(10, 99)}-${rand(100, 999)}-${rand(1000, 9999)}`
        })
    },
    BD: {
        regions: [
            ['Dhaka', '1000', 'Dhaka'],
            ['Chattogram', '4000', 'Chattogram']
        ],
        build: (region, postal, city) => ({
            address1: `${rand(1, 200)} ${pick(['Gulshan', 'Banani', 'Dhanmondi'])} Ave`,
            city,
            region,
            postal,
            phone: `+880-1${rand(3, 9)}-${rand(10000000, 99999999)}`
        })
    },
    EG: {
        regions: [
            ['Cairo', '11511', 'Cairo'],
            ['Alexandria', '21500', 'Alexandria']
        ],
        build: (region, postal, city) => ({
            address1: `${rand(1, 200)} ${pick(['Nile', 'Tahrir', 'Corniche'])} St`,
            city,
            region,
            postal,
            phone: `+20-1${rand(0, 5)}-${rand(1000, 9999)}-${rand(1000, 9999)}`
        })
    },
    BO: {
        regions: [
            ['La Paz', '0000', 'La Paz'],
            ['Santa Cruz', '0000', 'Santa Cruz de la Sierra'],
            ['Cochabamba', '0000', 'Cochabamba']
        ],
        build: (region, postal, city) => ({
            address1: `Calle ${pick(['Murillo', 'Sucre', 'Bolívar', 'Comercio'])} #${rand(1, 900)}`,
            city,
            region,
            postal,
            phone: `+591-${rand(2, 7)}-${rand(1000000, 9999999)}`
        })
    }
};

function generateBillingAddress(countryCode = 'JP') {
    const code = String(countryCode || 'JP').toUpperCase();
    const pool = POOLS[code] || POOLS.US;
    const [region, postal, city] = pick(pool.regions);
    return {
        country: code,
        holder: `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`,
        ...pool.build(region, postal, city)
    };
}

module.exports = { DEFAULT_COUNTRIES, generateBillingAddress };
