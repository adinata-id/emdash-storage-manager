# emdash-storage-manager

Move an [EmDash](https://emdashcms.com) site's media between local disk and any S3-compatible bucket (Cloudflare R2, AWS S3, MinIO, …) from the EmDash admin, with a progress bar, verification pass, and one-click rollback.

- Copies, verifies, then switches the active storage mode. No restart is needed.
- Keeps local files after moving to S3 until you explicitly run **Delete local files** (which only deletes local files already present in the bucket).
- Upgrades to a tagged GitHub release; no build step in the package.

## Requirements

- Node adapter (`@astrojs/node`, standalone or similar) running **one server process** with a **persistent disk** for the uploads directory. This package uses `node:fs` and cannot run on Cloudflare Workers or other edge runtimes.
- EmDash `>=1.7.1 <2` (tested with 1.8.0) and Astro `>=7`.
- A site that still has the local uploads directory (it is kept as the rollback source).
- One bucket per site.

The S3 SDK packages are peer dependencies that must be installed in the site:

```bash
npm install github:adinata-id/emdash-storage-manager#v0.1.0 @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
```

If `npm ci` cannot fetch the `github:` dependency (for example, without SSH in CI), use the tarball URL instead:

```bash
npm install https://github.com/adinata-id/emdash-storage-manager/archive/refs/tags/v0.1.0.tar.gz @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
```

## Configure `astro.config.mjs`

Replace the site's `local(...)` storage with the storage manager adapter and plugin. Keep the site's own database/cache integration options as they are.

```js
import node from "@astrojs/node";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import { sqlite } from "emdash/db";
import emdash, { memoryCache } from "emdash/astro";
import { storageManager } from "emdash-storage-manager";

const uploadsDirectory = "./data/uploads";

const media = storageManager({
  directory: uploadsDirectory,
  // Optional: override the state file location (default is shown below).
  // stateFile: "./data/storage-manager.json",
  // Optional: serve uploaded media from a CDN prefix instead of the site route.
  // publicUrl: "https://cdn.example.com",
});

export default defineConfig({
  output: "server",
  adapter: node({ mode: "standalone" }),
  integrations: [
    react(),
    emdash({
      siteUrl: "https://example.com",
      database: sqlite({ url: "file:./data/emdash.db" }),
      objectCache: memoryCache({ defaultTtl: 60 }),
      storage: media.storage,
      plugins: [media.plugin],
    }),
  ],
});
```

Open the admin page at `/_emdash/admin/plugins/storage-manager/storage` (under **Plugins → Media Storage**).

### Options

| Option | Default | Purpose |
|---|---|---|
| `directory` | required | Local uploads directory (the same path previously passed to `local({ directory })`). |
| `stateFile` | sibling of `directory`: `storage-manager.json` | File holding the active mode and encrypted S3 credentials. For `./data/uploads` this is `./data/storage-manager.json`; in production with `/var/lib/kangserver/uploads` it is `/var/lib/kangserver/storage-manager.json`. |
| `publicUrl` | none | Prefix used by `getPublicUrl` for S3 mode (e.g. CDN URL). When unset, media is served by the site at `/_emdash/api/media/file/<key>`. |

`publicUrl` is part of the build-time storage config: changing it requires a rebuild. If the bucket is public (or reached through a CDN), `backups/` (whole-site archives from EmDash backups) and `transfers/` also live in the same bucket — block those paths at the CDN so they are never exposed.

By default media is served through the site's `/_emdash/api/media/file/...` route and uploads go through the server, so no bucket CORS setup is needed. Signed direct-upload URLs are not supported by this adapter (EmDash falls back to server uploads).

### If the build cannot resolve the adapter

If the Astro SSR build cannot resolve `emdash/storage/s3` or `@aws-sdk/*` from the package, add the package to Vite's SSR noExternal list:

```js
export default defineConfig({
  // …
  vite: {
    ssr: {
      noExternal: ["emdash-storage-manager"],
    },
  },
});
```

## Cloudflare R2 setup

1. Create an R2 bucket dedicated to this site.
2. Create an R2 API token with **Object Read & Write** permission, limited to that bucket.
3. In the admin **S3 connection** form enter:
   - **Endpoint**: the S3 API URL from the R2 dashboard **without the bucket name**, e.g. `https://<account-id>.r2.cloudflarestorage.com` (a path or query string is rejected).
   - **Bucket**: the bucket name.
   - **Region**: `auto` (leave empty to use `auto`).
   - **Access key ID** / **Secret access key**: from the API token.
4. Save with **Test & save**. The plugin uploads, downloads, compares, lists, and deletes a temporary `.emdash-storage-manager-test-<uuid>` object before saving. A failed test saves nothing.
5. Click **Move to S3**.

The test also warns if the bucket's first listing page already contains files that are not in the local uploads directory. Use an empty dedicated bucket so site media is not mixed with other files.

## State file and encryption

The plugin stores its state in `storage-manager.json` (or `stateFile`):

```json
{
  "version": 1,
  "mode": "local",
  "s3": {
    "endpoint": "https://<account-id>.r2.cloudflarestorage.com",
    "bucket": "site-media",
    "region": "auto",
    "accessKeyId": "…",
    "secret": { "iv": "…", "tag": "…", "data": "…" }
  }
}
```

- The secret access key is encrypted with AES-256-GCM using `EMDASH_ENCRYPTION_KEY` (first key for writes, all comma-separated keys tried for reads). Keep `EMDASH_ENCRYPTION_KEY` set and stable on the server. If the key is missing, the config form is disabled; if it no longer matches, the stored secret is unreadable and must be re-entered.
- The file is written atomically with mode `0600` and is gitignored when it lives under `data/`. Back it up together with the database; it carries the S3 configuration and encrypted secret.
- The mode is read from disk on each storage operation, so editing the file takes effect immediately without restarting the server.

## Backups

- **Keep the state file in server backups** alongside `data/uploads` and the database.
- **The bucket is not included in server backups.** EmDash's automatic backups stored in the bucket (`backups/`) are not part of local server backups either. Enable backups or object versioning at your S3/R2 provider for bucket durability.
- Moving to S3 **does not delete local files**. That keeps server backups complete until you decide otherwise. **Delete local files** removes a local file only when the same key exists in the bucket; files missing from the bucket are kept on disk and reported. Once local files are deleted, media exists only in the bucket.
- When an S3-backed site uses `publicUrl`, make sure a public bucket or CDN does not expose `backups/` or `transfers/`.

## Emergency switch when the bucket is unreachable

Edit `storage-manager.json` and set:

```json
{ "version": 1, "mode": "local", "s3": { … } }
```

The next storage operation uses local disk immediately — no restart needed. Files that were uploaded to the bucket since the migration are missing until the bucket is reachable again; new uploads during the emergency go to local disk. Once the bucket is back, switch back to `"mode": "s3"` (or run **Back to local disk** from the admin when the bucket is reachable) and run a transfer/cleanup as appropriate.

If the local uploads were already deleted on disk (via **Delete local files**) while the bucket is unreachable, only files still present in the bucket can be recovered once it returns.

## Removing the package

1. From the admin, while the bucket is reachable, click **Back to local disk** and wait for it to complete. This copies everything from the bucket that is missing locally and switches the mode back to `"local"`.
2. In `astro.config.mjs`, replace `storage: media.storage` with the original `storage: local({ directory: uploadsDirectory, baseUrl: "/_emdash/api/media/file" })`, remove `plugins: [media.plugin]` and the `storageManager` import/call.
3. Uninstall the package and S3 SDK dependencies:

```bash
npm uninstall emdash-storage-manager @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
```

4. Rebuild the site. The `storage-manager.json` file can be deleted once the site is back on local storage.

## Development

```bash
npm test
node test/s3-stub.js 9100   # in-memory path-style S3 stub for manual testing
```

The test suite starts an in-memory path-style S3 stub (`test/s3-stub.js`) and covers transfers with paging, non-MD5 ETags, failed puts, cancellation, cleanup, S3-mode fallback/deletes, config validation, and corrupt state files.

## Bahasa Indonesia (ringkas)

**emdash-storage-manager** memindahkan media situs EmDash antara disk lokal dan bucket kompatibel S3/R2 langsung dari admin.

- **Kebutuhan:** adapter Node dengan satu proses server dan disk persisten (bukan Cloudflare Workers), EmDash >= 1.7.1, serta paket `@aws-sdk/client-s3` dan `@aws-sdk/s3-request-presigner` di situs.
- **Instalasi:** `npm install github:adinata-id/emdash-storage-manager#v0.1.0 @aws-sdk/client-s3 @aws-sdk/s3-request-presigner` (atau URL tarball rilis bila GitHub via SSH tidak tersedia).
- **Konfigurasi:** buat `const media = storageManager({ directory: "./data/uploads" });` lalu di `emdash({ storage: media.storage, plugins: [media.plugin] })`. Halaman admin ada di `/_emdash/admin/plugins/storage-manager/storage`.
- **R2:** buat bucket khusus, token API dengan izin **Object Read & Write** dibatasi ke bucket itu, isi endpoint tanpa nama bucket (mis. `https://<account-id>.r2.cloudflarestorage.com`), bucket, region `auto`, access key ID, dan secret access key. Tombol **Uji & simpan** menguji unggah/unduh/daftar/hapus objek uji sebelum menyimpan.
- **State:** `storage-manager.json` (default di sebelah folder `uploads`) menyimpan mode dan kredensial S3 dengan secret terenkripsi memakai `EMDASH_ENCRYPTION_KEY`. Jangan mengubah atau menghilangkan kunci itu; file state perlu ikut dicadangkan.
- **Backup:** file di bucket tidak ikut backup server. Aktifkan backup atau versioning di penyedia S3. File lokal tidak dihapus saat migrasi; tombol **Hapus file lokal** hanya menghapus file yang sudah ada di bucket. Bila memakai `publicUrl`/CDN, blokir path `backups/` dan `transfers/`.
- **Darurat (bucket tidak bisa diakses):** ubah `"mode"` menjadi `"local"` di `storage-manager.json`; langsung berlaku tanpa restart. File yang sebelumnya diunggah ke bucket belum tersedia sampai bucket kembali.
- **Melepas paket:** jalankan **Kembali ke disk lokal**, lalu kembalikan `storage: local({...})` dan hapus `plugins: [media.plugin]` di `astro.config.mjs`, uninstall paket, dan rebuild.
