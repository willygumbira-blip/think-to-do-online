# Think To Do Public — Server Online + APK Online

Paket siap deploy: server Node.js **tanpa dependency eksternal** (hanya built-in
`http`/`crypto`/`fs`), frontend satu halaman, dan APK online (WebView).

Fitur:
- Daftar / masuk dengan **username + password** (password di-hash scrypt + salt).
- Data tiap user terpisah: tugas (tambah, checkbox selesai, hapus), profil nama.
- Upload foto (dikompres di HP/browser jadi maks 512px) → header poster
  "Hello [Nama]" dengan tab Kalender / Belum Selesai / Selesai / Laporan di bawahnya.
- Foto jadi kartun 3D lewat **Gemini image API** kalau env `GEMINI_API_KEY` diisi.
  Kalau tidak ada key, foto asli yang dipakai dan diberi label jujur
  "Foto asli (belum kartun — API belum aktif)" — tidak pura-pura kartun.

## Struktur

```
think-to-do-online/
  server.js          <- server (node server.js)
  package.json       <- start script untuk hosting
  public/index.html  <- frontend (tema ungu kaca, bola-bola ungu)
  data/              <- db.json + uploads/ (dibuat otomatis; JANGAN commit)
  apk/               <- APK online (WebView), build.sh, config URL server
```

## Jalan lokal (tes)

```bash
cd think-to-do-online
node server.js
# buka http://localhost:3000
```

Env yang dipakai server:

| Env | Wajib | Keterangan |
|---|---|---|
| `PORT` | tidak | Port server. Hosting gratis biasanya mengisi otomatis. Default 3000. |
| `GEMINI_API_KEY` | tidak | API key Gemini untuk foto→kartun. Tanpa ini, foto asli dipakai. |
| `GEMINI_IMAGE_MODEL` | tidak | Default `gemini-2.5-flash-image`. |
| `DATA_DIR` | tidak | Folder data. Default `./data`. |

## Deploy hosting gratis (pilih salah satu)

Catatan penting dulu: di hosting gratis, filesystem biasanya **ephemeral** —
file di `data/` (akun, tugas, foto) bisa hilang saat server restart/redeploy.
Cukup untuk mulai dan tes. Kalau user sudah banyak, pindah data ke database
gratis permanen (mis. Supabase/Neon) — bilang ke ubul, nanti dimigrasikan.

### Opsi A — Render (paling gampang)

1. Daftar di render.com pakai akun Google.
2. Upload folder `think-to-do-online` ini ke GitHub (repo baru), atau pakai
   "New → Web Service" lalu hubungkan repo tersebut.
3. Setting: Runtime **Node**, Build Command kosong/`npm install` (tidak ada
   dependency), Start Command **`node server.js`**, plan **Free**.
4. Di tab **Environment**, tambah `GEMINI_API_KEY` kalau punya (opsional).
   `PORT` tidak usah diisi, Render mengisi sendiri.
5. Deploy → dapat URL seperti `https://think-to-do-public.onrender.com`.
   Catatan: free tier Render "tidur" kalau idle; buka pertama bisa lambat ~30-60 detik.

### Opsi B — Railway

1. Daftar di railway.app pakai GitHub.
2. New Project → Deploy from GitHub repo (folder ini).
3. Railway otomatis menjalankan `npm start`. Tambah variable `GEMINI_API_KEY`
   kalau punya. Generate domain di Settings → Networking.

### Opsi C — Fly.io

1. Daftar di fly.io, install `flyctl`, login.
2. Di folder ini: `fly launch` (pilih region Singapore `sin`), lalu `fly deploy`.
3. Set secret: `fly secrets set GEMINI_API_KEY=...` (opsional).

## Setelah dapat URL server → APK final

APK online yang sudah dibuild masih memakai placeholder
`https://GANTI-DENGAN-URL-SERVER`, jadi **belum bisa dipakai** sebelum URL asli masuk.

Cara ganti URL lalu build ulang:

1. Edit `apk/app/assets/config.txt`, isi satu baris URL server, contoh:
   `https://think-to-do-public.onrender.com`
2. Jalankan `bash apk/build.sh`.
3. Hasil: `apk/build/think-to-do-online.apk` — package
   `com.gumbir.thinktodo.online`, jadi tidak menimpa APK offline
   (`com.gumbir.thinktodo`). Keduanya bisa terinstall bersamaan.

Paling gampang: kasih URL servernya ke ubul, ubul yang build APK final + kirim link download.

## Keamanan singkat

- Password tidak pernah disimpan polos (scrypt + salt per user).
- Session token acak 32 byte, disimpan di localStorage browser/APK.
- Jangan commit folder `data/` dan jangan taruh `GEMINI_API_KEY` di kode —
  selalu lewat Environment/Secret di hosting.
