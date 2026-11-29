require('dotenv').config(); // Membaca konfigurasi dari file .env
const express = require('express');
const mysql = require('mysql2/promise');
const multer = require('multer');
const path = require('path');
const cors = require('cors');
const fs = require('fs');
const Groq = require('groq-sdk');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_VERCEL = Boolean(process.env.VERCEL);

const DEFAULT_PRODUCT_IMAGE = '/images/furniture-fallback.svg';
const LEGACY_PRODUCT_IMAGE_PREFIX = 'https://images.unsplash.com/photo-1555041469-a586c61ea9bc';
const PRODUCT_IMAGES = {
    'l putus rectangle': '/images/products/l-putus-rectangle.jpg',
    'l putus vios': '/images/products/l-putus-vios.jpg',
    'l putus civic': '/images/products/l-putus-civic.jpg',
    'sofa sudut ilufa': '/images/products/sofa-sudut-ilufa.jpg',
    'sofa ornhis': '/images/products/sofa-ornhis.jpg',
    'sofa cancer': '/images/products/sofa-cancer.jpg',
    'sofa beranak / ottoman': '/images/products/sofa-beranak-ottoman.jpg',
    'sofa gelombang cinta / curved': '/images/products/sofa-gelombang-cinta.jpg',
    'jaguar series sofa': '/images/products/jaguar-series-sofa.jpg',
    'boxy sofa / boxer': '/images/products/boxy-sofa-boxer.jpg',
    'sofa headrest': '/images/products/sofa-headrest.jpg',
    'sofa elfa': '/images/products/sofa-elfa.jpg',
    'sofa dolphin': '/images/products/sofa-dolphin.jpg',
    'sofa demini': '/images/products/sofa-demini.jpg',
    'sofa bed': '/images/products/sofa-bed.jpg'
};

// ====================================================================
// 1. SETUP DIREKTORI UPLOAD (Aman untuk Read-Only Filesystem Vercel)
// ====================================================================
const uploadDir = IS_VERCEL
    ? path.join('/tmp', 'uploads')
    : path.join(__dirname, 'public', 'uploads');

try {
    if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
    }
} catch (err) {
    console.warn('Upload directory warning:', err.message);
}

function getProductImage(product) {
    const name = String(product.nama || '').trim().toLowerCase();
    const mappedImage = PRODUCT_IMAGES[name] || DEFAULT_PRODUCT_IMAGE;
    const imageUrl = typeof product.foto_url === 'string' ? product.foto_url.trim() : '';

    if (!imageUrl || imageUrl.startsWith(LEGACY_PRODUCT_IMAGE_PREFIX)) {
        return mappedImage;
    }

    if (imageUrl.startsWith('/uploads/') || imageUrl.startsWith('/images/products/')) {
        const imagePath = path.resolve(__dirname, 'public', imageUrl.slice(1));
        const imageRoot = imageUrl.startsWith('/uploads/')
            ? path.join(__dirname, 'public', 'uploads')
            : path.join(__dirname, 'public', 'images', 'products');
        if (!imagePath.startsWith(imageRoot + path.sep) || !fs.existsSync(imagePath)) {
            return mappedImage;
        }
    }

    return imageUrl;
}

function withProductImage(product) {
    return { ...product, foto_url: getProductImage(product) };
}

// ====================================================================
// 2. INISIALISASI GROQ AI SDK (Aman jika GROQ_API_KEY belum diisi)
// ====================================================================
const groq = process.env.GROQ_API_KEY
    ? new Groq({ apiKey: process.env.GROQ_API_KEY })
    : null;

// ====================================================================
// 3. KREDENSIAL ADMIN PANEL RS FURNITURE
// ====================================================================
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const ADMIN_PIN = process.env.ADMIN_PIN || '211204';

// ====================================================================
// 4. MIDDLEWARE
// ====================================================================
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Konfigurasi Multer untuk upload gambar produk
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({ storage });

// ====================================================================
// 5. KONEKSI DATABASE MYSQL (LOKAL & AIVEN CLOUD)
// ====================================================================
const isLocalDb = !process.env.DB_HOST || process.env.DB_HOST === 'localhost' || process.env.DB_HOST === '127.0.0.1';

const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT, 10) || 3309,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD !== undefined ? process.env.DB_PASSWORD : '',
    database: process.env.DB_NAME || 'rs_furniture',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    decimalNumbers: true,
    ...(isLocalDb ? {} : { ssl: { rejectUnauthorized: false } })
};

const pool = mysql.createPool(dbConfig);

// ====================================================================
// 6. ENDPOINT STATUS DATABASE
// ====================================================================
app.get('/api/db/status', async (req, res) => {
    try {
        const [rows] = await pool.query("SELECT DATABASE() as database_name, VERSION() as mysql_version");
        const [countRow] = await pool.query("SELECT COUNT(*) as total_produk FROM produk");

        res.json({
            status: "connected",
            message: "Berhasil terhubung ke database MySQL!",
            database: rows[0].database_name,
            mysql_version: rows[0].mysql_version,
            total_produk: countRow[0].total_produk,
            config: {
                host: dbConfig.host,
                port: dbConfig.port,
                user: dbConfig.user
            }
        });
    } catch (err) {
        res.status(500).json({
            status: "error",
            message: "Gagal terhubung ke database MySQL.",
            error: err.message
        });
    }
});

// ====================================================================
// 7. ENDPOINT KATALOG PRODUK (READ)
// ====================================================================
app.get('/api/produk', async (req, res) => {
    try {
        const { kategori, max_budget, search } = req.query;

        let query = "SELECT * FROM produk WHERE 1=1";
        let params = [];

        if (kategori && kategori !== 'Semua') {
            query += " AND kategori = ?";
            params.push(kategori);
        }

        if (max_budget && !isNaN(max_budget) && Number(max_budget) > 0) {
            query += " AND harga <= ?";
            params.push(Number(max_budget));
        }

        if (search) {
            query += " AND (nama LIKE ? OR bahan LIKE ?)";
            params.push(`%${search}%`, `%${search}%`);
        }

        query += " ORDER BY harga ASC";

        const [rows] = await pool.query(query, params);
        res.json(rows.map(withProductImage));
    } catch (err) {
        console.error("Error GET /api/produk:", err.message);
        res.status(500).json({
            error: "Gagal mengambil data produk dari MySQL: " + err.message
        });
    }
});

app.get('/api/produk/:id', async (req, res) => {
    try {
        const [rows] = await pool.query("SELECT * FROM produk WHERE id = ?", [req.params.id]);

        if (!rows || rows.length === 0) {
            return res.status(404).json({
                message: "Produk tidak ditemukan"
            });
        }

        res.json(withProductImage(rows[0]));
    } catch (err) {
        console.error("Error GET /api/produk/:id:", err.message);
        res.status(500).json({
            error: "Gagal mengambil detail produk: " + err.message
        });
    }
});

// ====================================================================
// 8. ENDPOINT CHATBOT AI (GROQ)
// ====================================================================
app.post('/api/chat', async (req, res) => {
    const { message } = req.body;

    if (!message) {
        return res.status(400).json({
            error: "Pesan tidak boleh kosong"
        });
    }

    if (!groq) {
        return res.json({
            reply: "Fitur AI belum dikonfigurasi (GROQ_API_KEY belum diisi). Silakan hubungi admin via WhatsApp di 081-215-618-998."
        });
    }

    try {
        let productContext = "[]";
        try {
            const [products] = await pool.query(
                "SELECT nama, kategori, bahan, harga, deskripsi FROM produk"
            );
            productContext = JSON.stringify(products);
        } catch (dbErr) {
            console.warn("Peringatan: Gagal membaca produk untuk AI context:", dbErr.message);
        }

        const systemPrompt = `
Kamu adalah Customer Service AI yang ramah dan profesional untuk toko 'RS Furniture'.

Kontak WhatsApp Admin RS Furniture:
081-215-618-998.

Keunggulan Toko:
- Seluruh produk bergaransi 1 Tahun.
- Bebas memilih dan meng-custom warna tanpa biaya tambahan.

Berikut adalah daftar katalog produk yang saat ini tersedia di database toko kami:

${productContext}

Instruksi Respons:
1. Jawab pertanyaan pelanggan dengan sopan dan ramah dalam bahasa Indonesia.
2. Rekomendasikan nama produk beserta harganya dari data di atas jika pelanggan bertanya tentang produk/budget.
3. Jawab pertanyaan dengan ringkas dan langsung pada intinya.
`;

        const chatCompletion = await groq.chat.completions.create({
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: message }
            ],
            model: "openai/gpt-oss-120b",
            temperature: 0.5,
            max_tokens: 300
        });

        const reply = chatCompletion.choices[0]?.message?.content ||
            "Maaf, terjadi kendala saat memproses balasan.";

        res.json({ reply });

    } catch (error) {
        console.error("Groq API Error:", error.message);
        res.status(500).json({
            reply: "Maaf, sistem AI sedang tidak dapat dijangkau. Silakan hubungi admin via WhatsApp di 081-215-618-998."
        });
    }
});

// ====================================================================
// 9. ENDPOINT AUTENTIKASI ADMIN
// ====================================================================
app.post('/api/admin/login', (req, res) => {
    const { username, password, pin } = req.body || {};

    if (pin !== undefined && pin !== null && String(pin).trim() !== '') {
        const cleanPin = String(pin).trim();
        if (cleanPin === String(ADMIN_PIN).trim()) {
            return res.json({
                success: true,
                message: 'Login berhasil!',
                admin: { username: ADMIN_USERNAME },
                token: 'rs-admin-auth-' + Buffer.from(`${ADMIN_USERNAME}:${Date.now()}`).toString('base64')
            });
        }
        return res.status(401).json({
            success: false,
            message: 'PIN admin yang dimasukkan salah.'
        });
    }

    if (!username || !password) {
        return res.status(400).json({
            success: false,
            message: 'Username dan password wajib diisi.'
        });
    }

    const cleanUsername = String(username).trim();
    const cleanPassword = String(password).trim();

    if (
        (cleanUsername === ADMIN_USERNAME && cleanPassword === ADMIN_PASSWORD) ||
        (cleanUsername === ADMIN_USERNAME && cleanPassword === ADMIN_PIN)
    ) {
        return res.json({
            success: true,
            message: 'Login berhasil!',
            admin: { username: cleanUsername },
            token: 'rs-admin-auth-' + Buffer.from(`${cleanUsername}:${Date.now()}`).toString('base64')
        });
    }

    return res.status(401).json({
        success: false,
        message: 'Username atau password admin salah!'
    });
});

app.get('/api/admin/check', (req, res) => {
    res.json({
        status: 'active',
        admin_ready: true
    });
});

// ====================================================================
// 10. ENDPOINT ADMIN: TAMBAH & HAPUS PRODUK (MYSQL)
// ====================================================================
app.post('/api/produk', upload.single('foto'), async (req, res) => {
    try {
        const {
            nama,
            kategori,
            bahan,
            panjang,
            lebar,
            tinggi,
            harga,
            deskripsi,
            stok
        } = req.body;

        const foto_url = req.file
            ? `/uploads/${req.file.filename}`
            : getProductImage({ nama });

        const sql = `
            INSERT INTO produk
            (nama, kategori, bahan, panjang, lebar, tinggi, harga, deskripsi, foto_url, stok)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        const [result] = await pool.query(sql, [
            nama,
            kategori,
            bahan,
            panjang ? Number(panjang) : null,
            lebar ? Number(lebar) : null,
            tinggi ? Number(tinggi) : null,
            Number(harga),
            deskripsi || '',
            foto_url,
            stok ? Number(stok) : 5
        ]);

        res.json({
            id: result.insertId,
            message: "Produk berhasil ditambahkan ke database MySQL!"
        });
    } catch (err) {
        console.error("Error POST /api/produk:", err.message);
        res.status(500).json({
            error: "Gagal menyimpan produk ke database MySQL: " + err.message
        });
    }
});

app.delete('/api/produk/:id', async (req, res) => {
    try {
        const [result] = await pool.query("DELETE FROM produk WHERE id = ?", [req.params.id]);

        if (result.affectedRows === 0) {
            return res.status(404).json({
                message: "Produk tidak ditemukan atau sudah dihapus."
            });
        }

        res.json({
            message: "Produk berhasil dihapus dari database MySQL"
        });
    } catch (err) {
        console.error("Error DELETE /api/produk/:id:", err.message);
        res.status(500).json({
            error: "Gagal menghapus produk: " + err.message
        });
    }
});

// ====================================================================
// 11. JALANKAN SERVER LOKAL / EKSPOR UNTUK VERCEL
// ====================================================================
if (!IS_VERCEL) {
    app.listen(PORT, () => {
        console.log(`🚀 Server RS Furniture aktif di http://localhost:${PORT}`);
    });
}

module.exports = app;