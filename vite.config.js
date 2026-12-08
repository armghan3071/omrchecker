import { defineConfig } from 'vite';
import { resolve } from 'path';

// `npm run build`     -> publishable library (dist/omr-checker.js + .umd.cjs)
// `npm run build:pwa` -> self-contained installable offline app (dist-pwa/)
export default defineConfig(async ({ mode }) => {
    const isPwa = mode === 'pwa';

    let plugins = [];
    if (isPwa) {
        const { VitePWA } = await import('vite-plugin-pwa');
        plugins = [
            VitePWA({
                registerType: 'autoUpdate',
                // No OpenCV assets here: the worker loads them dynamically at
                // runtime. workbox.runtimeCaching below makes CDN responses
                // available offline after the first load.
                manifest: {
                    name: 'OMRChecker Offline Scanner',
                    short_name: 'OMRChecker',
                    description: 'Offline OMR sheet scanning in the browser',
                    display: 'standalone',
                    orientation: 'portrait',
                    start_url: './',
                    background_color: '#ffffff',
                    theme_color: '#007bff'
                },
                workbox: {
                    // Workbox skips anything above 2 MiB by default, which would
                    // silently drop the ~8 MB OpenCV .wasm from the precache.
                    maximumFileSizeToCacheInBytes: 16 * 1024 * 1024,
                    globPatterns: ['**/*.{js,mjs,css,html,wasm,png,svg,json}'],
                    runtimeCaching: [
                        {
                            urlPattern: /^https:\/\/cdn\.jsdelivr\.net\/npm\/@techstark\/opencv-js/i,
                            handler: 'CacheFirst',
                            options: {
                                cacheName: 'opencv-wasm-cache',
                                expiration: {
                                    maxEntries: 4,
                                    maxAgeSeconds: 60 * 60 * 24 * 90
                                },
                                cacheableResponse: { statuses: [0, 200] }
                            }
                        }
                    ]
                }
            })
        ];
    }

    return {
        // P4.2: a dedicated, separately cached ES module worker chunk (never an
        // inline blob, so `worker-src 'self'` holds).
        // The entry name is pinned: Vite's default is `assets/worker-[hash].js`,
        // which changed on every build that touched any module the worker
        // imports. Code-split chunks keep their hashes, so imports stay valid.
        worker: {
            format: 'es',
            rollupOptions: {
                output: { entryFileNames: 'assets/worker.js' }
            }
        },
        plugins,
        build: isPwa
            ? {
                outDir: 'dist-pwa',
                target: 'es2020'
            }
            : {
                // Consumers bundle the library into their own app: keep asset URLs
                // relative to the module and do not ship the 8 MB wasm in dist/.
                base: './',
                copyPublicDir: false,
                lib: {
                    entry: resolve(__dirname, 'app.mjs'),
                    name: 'OMRChecker',
                    fileName: 'omr-checker'
                }
            }
    };
});
