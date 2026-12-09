/**
 * Builds the unpacked extension (load it via chrome://extensions → Developer mode → Load unpacked).
 *
 *   pnpm build          production build (Elysium mainnet + testnet) → dist/
 *   pnpm build:dev      + "Local (anvil)" network with packages/client/deployments/31337.json embedded if present → dist/
 *   pnpm build:live     a dev build (+ localhost origins for Sotto Connect) with Elysium MAINNET's service URLs baked in
 *                       → dist/. Defaults = services on this computer; override with
 *                       SOTTO_INDEXER_URL (8081), SOTTO_RELAYER_URL (8082), SOTTO_KEEPER_URL (8084),
 *                       SOTTO_HL_PROXY_URL (8085). For local testing only, never a release
 *   pnpm build:store    production build for the Chrome Web Store / Edge Add-ons → dist-store/
 *                       (no `key` in the manifest: the store assigns the id; no source maps; fails if a file is missing)
 *   pnpm build:devmode  the same production build WITH the public `key` from keys/devmode-public-key.txt → dist-devmode/
 *                       (fixed extension id for "Load unpacked" installs; the private key never enters the repo)
 *
 * The manifest, names and icons come from src/brand.ts.
 *
 * `--rewards` (or SOTTO_REWARDS=on) with any of the above: the rewards tasks (points, the Rewards tab, sotto_rewards
 * for the site; src/background/rewards.ts, src/popup/rewards.ts). Off by default, like the site's
 * features.rewardsPublic: then none of it is bundled, the deployment's `rewards` address is dropped, and a minified
 * build fails on any trace of it.
 */
import { build, type Plugin } from 'esbuild'
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { BRAND } from './src/brand'

const here = import.meta.dirname
const live = process.argv.includes('--live')
const dev = process.argv.includes('--dev') || live
const store = process.argv.includes('--store')
const devmode = process.argv.includes('--devmode')
if ([dev, store, devmode].filter(Boolean).length > 1) throw new Error('pick one of --dev / --live, --store, --devmode')
const rewards = !process.argv.includes('--no-rewards') && process.env.SOTTO_REWARDS !== 'off' // released 2026-12-02 (was opt-in --rewards)
/** release builds (store / devmode zip): production code, every packaged file must exist */
const release = store || devmode
const dist = resolve(here, store ? 'dist-store' : devmode ? 'dist-devmode' : 'dist')
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
const repo = resolve(here, '../..')

rmSync(dist, { recursive: true, force: true })
mkdirSync(join(dist, 'icons'), { recursive: true })

// ------------------------------------------------------------------ bundles

const localDeploymentFile = join(repo, 'packages/client/deployments/31337.json')
const localDeployment = dev && existsSync(localDeploymentFile) ? JSON.parse(readFileSync(localDeploymentFile, 'utf8')) : null

/** `--live`: mainnet service URLs (http://localhost / 127.0.0.1 or https only, like Settings accepts) */
const liveUrl = (env: string, port: number) => {
  const u = (process.env[env] || `http://127.0.0.1:${port}`).trim().replace(/\/+$/, '')
  if (!/^https:\/\/[^/]+$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u)) throw new Error(`${env}: ${u} must be https://host or http://localhost:port`)
  return u
}
const liveServices = live
  ? {
      indexerUrl: liveUrl('SOTTO_INDEXER_URL', 8081),
      relayerUrl: liveUrl('SOTTO_RELAYER_URL', 8082),
      keeperUrl: liveUrl('SOTTO_KEEPER_URL', 8084),
      hlProxyUrl: liveUrl('SOTTO_HL_PROXY_URL', 8085),
    }
  : null

const sdkDir = join(repo, 'packages/client')
/** real directory of a package the client library depends on (pnpm: node_modules/<name> is a symlink into the store) */
const pkgDir = (name: string, from = sdkDir) => realpathSync(join(from, 'node_modules', name))
const bbDir = pkgDir('@aztec-foundation/bb.js')
const noirDir = pkgDir('@noir-lang/noir_js')

/**
 * The extension only proves for the multi-asset vault (Noir/UltraHonk, bb.js). The client library's v1 Groth16 path (`prove`,
 * per-token pools) is never called here, so its `snarkjs` import is replaced by a stub that throws: no snarkjs or
 * ffjavascript (blob: workers, URL.createObjectURL at load) in any bundle.
 */
const noSnarkjs: Plugin = {
  name: 'no-snarkjs',
  setup(b) {
    b.onResolve({ filter: /^snarkjs$/ }, () => ({ path: 'snarkjs', namespace: 'no-snarkjs' }))
    b.onLoad({ filter: /.*/, namespace: 'no-snarkjs' }, () => ({
      contents: "export const groth16 = { fullProve() { throw new Error('Groth16 (v1 pools) is not available in the extension') } }",
      loader: 'js',
    }))
  },
}

/**
 * MV3 forbids dynamic code, and the extension CSP blocks it anyway. msgpackr (pulled in by bb.js) has an optional
 * speed-up that builds object readers with `new Function` inside try/catch and falls back to its plain reader when that
 * throws. The call is replaced by one that always throws, so the shipped bundles contain no `new Function` at all and
 * behave exactly as they already do under the CSP.
 */
const noDynamicCode: Plugin = {
  name: 'no-dynamic-code',
  setup(b) {
    b.onLoad({ filter: /[\\/]msgpackr[\\/].*\.js$/ }, (args) => {
      const src = readFileSync(args.path, 'utf8')
      return { contents: src.replaceAll('new Function(', "(function () { throw new Error('dynamic code is disabled') })("), loader: 'js' }
    })
  },
}

/**
 * bb.js embeds its two WASM builds (single-threaded and threaded, ~4 MB gzip each) as base64 data: URLs in JS
 * modules. Bundled, that would put ~11 MB of base64 into the service worker, parsed on every worker start. Instead
 * the WASM is written to bb/*.wasm.gz as packaged files, and those modules export the file URL (bb.js fetches it and
 * gunzips it itself). Packaged files only: nothing is downloaded, nothing runs from blob:.
 */
const bbWasm: Plugin = {
  name: 'bb-wasm-files',
  setup(b) {
    b.onResolve({ filter: /^\.\/barretenberg(-threads)?\.js$/ }, (args) =>
      args.importer.includes('fetch_code') ? { path: join(args.resolveDir, args.path), namespace: 'bb-wasm' } : undefined)
    b.onLoad({ filter: /.*/, namespace: 'bb-wasm' }, (args) => {
      const name = basename(args.path, '.js')
      const out = join(dist, 'bb', `${name}.wasm.gz`)
      if (!existsSync(out)) {
        const m = /"data:application\/gzip;base64,([A-Za-z0-9+/=]+)"/.exec(readFileSync(args.path, 'utf8'))
        if (!m) throw new Error(`no embedded wasm in ${args.path} (bb.js changed?)`)
        mkdirSync(dirname(out), { recursive: true })
        writeFileSync(out, Buffer.from(m[1], 'base64'))
      }
      // resolved against the bundle that imports it (background.js / offscreen.js, both at the extension root)
      return { contents: `export default new URL('bb/${name}.wasm.gz', import.meta.url).href`, loader: 'js' }
    })
  },
}

/** while the rewards are off: the deployment files lose their `rewards` address (an unannounced pool) */
const rewardsOff: Plugin = {
  name: 'rewards-off',
  setup(b) {
    if (rewards) return
    b.onLoad({ filter: /[\\/]contracts[\\/]deployments[\\/][^\\/]+\.json$/ }, (args) => {
      const j = JSON.parse(readFileSync(args.path, 'utf8')) as Record<string, unknown>
      delete j.rewards
      return { contents: JSON.stringify(j), loader: 'json' }
    })
  },
}
/** our names and words only (viem's own eth_feeHistory field `reward` is not ours) */
const REWARDS_MENTION = /rewards|Reward|REWARD/

const common = {
  bundle: true,
  platform: 'browser' as const,
  target: 'chrome116',
  minify: !dev,
  sourcemap: dev ? ('inline' as const) : false,
  legalComments: 'none' as const,
  logLevel: 'warning' as const,
  define: {
    __DEV__: JSON.stringify(dev),
    // the Web Store build has no speed log at all (review-3 I-10)
    __STORE__: JSON.stringify(store),
    __LOCAL_DEPLOYMENT__: JSON.stringify(localDeployment),
    __LIVE_SERVICES__: JSON.stringify(liveServices),
    __REWARDS__: JSON.stringify(rewards),
    'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production'),
  },
}

const bbWorkers = join(bbDir, 'dest/browser/barretenberg_wasm')
await Promise.all([
  build({ ...common, entryPoints: [join(here, 'src/background/index.ts')], outfile: join(dist, 'background.js'), format: 'esm', plugins: [noSnarkjs, noDynamicCode, bbWasm, rewardsOff] }),
  build({ ...common, entryPoints: [join(here, 'src/offscreen/offscreen.ts')], outfile: join(dist, 'offscreen.js'), format: 'esm', plugins: [noSnarkjs, noDynamicCode, bbWasm, rewardsOff] }),
  // bb.js starts these with `new Worker(new URL('./main.worker.js' | './thread.worker.js', import.meta.url))`: with
  // the bundles at the extension root, those URLs point at these packaged files (offscreen document only)
  build({ ...common, entryPoints: [join(bbWorkers, 'barretenberg_wasm_main/factory/browser/main.worker.js')], outfile: join(dist, 'main.worker.js'), format: 'esm', plugins: [noDynamicCode, bbWasm] }),
  build({ ...common, entryPoints: [join(bbWorkers, 'barretenberg_wasm_thread/factory/browser/thread.worker.js')], outfile: join(dist, 'thread.worker.js'), format: 'esm', plugins: [noDynamicCode, bbWasm] }),
  build({ ...common, entryPoints: [join(here, 'src/popup/popup.ts')], outfile: join(dist, 'popup.js'), format: 'esm', plugins: [rewardsOff] }),
  // colour theme, a classic script in popup.html's <head>: runs before the first paint (src/popup/themeBoot.ts)
  build({ ...common, entryPoints: [join(here, 'src/popup/themeBoot.ts')], outfile: join(dist, 'theme.js'), format: 'iife' }),
  // dev builds: mock.html = the wallet screens on mock data (design review / screenshots, no keys, no network)
  ...(dev ? [build({ ...common, entryPoints: [join(here, 'src/popup/mock.ts')], outfile: join(dist, 'mock.js'), format: 'iife' })] : []),
  // content scripts are classic scripts: IIFE, no imports at runtime
  build({ ...common, entryPoints: [join(here, 'src/content/content.ts')], outfile: join(dist, 'content.js'), format: 'iife' }),
  build({ ...common, entryPoints: [join(here, 'src/inpage/inpage.ts')], outfile: join(dist, 'inpage.js'), format: 'iife' }),
])

// minified builds only (a dev build keeps dead branches): no trace of the rewards while they are off
if (!rewards && !dev) {
  for (const f of ['background.js', 'offscreen.js', 'popup.js', 'content.js', 'inpage.js']) {
    const m = REWARDS_MENTION.exec(readFileSync(join(dist, f), 'utf8'))
    if (m) throw new Error(`${f} mentions the rewards ("${m[0]}") but the build has no --rewards`)
  }
}

// ------------------------------------------------------------------ static files, circuits

for (const f of ['popup.html', 'popup.css', 'offscreen.html']) cpSync(join(here, 'static', f), join(dist, f))
// the side panel is the same page with body.sidepanel (taller, narrower, stays open)
const popupHtml = readFileSync(join(here, 'static/popup.html'), 'utf8')
writeFileSync(join(dist, 'sidepanel.html'), popupHtml.replace('<body>', '<body class="sidepanel">'))
if (dev) writeFileSync(join(dist, 'mock.html'), popupHtml.replace('<script type="module" src="popup.js">', '<script src="mock.js"></script> <script type="module" src="popup.js">'))
// Gloock (headings only), packaged: extension pages never load fonts or styles from the network
cpSync(join(here, 'static/fonts'), join(dist, 'fonts'), { recursive: true })
// token logos shown without any network request (static/tokens/SOURCES.txt)
cpSync(join(here, 'static/tokens'), join(dist, 'tokens'), { recursive: true })

// Noir witness generation (acvm_js, noirc_abi): wasm-bindgen loads `new URL('<name>_bg.wasm', import.meta.url)`,
// i.e. next to the bundle
for (const [p, f] of [['acvm_js', 'acvm_js_bg.wasm'], ['noirc_abi', 'noirc_abi_wasm_bg.wasm']])
  cpSync(join(noirDir, '..', p, 'web', f), join(dist, f))

// the vault circuit (UltraHonk): program, verification key and the SRS slice it needs (no CRS download at runtime)
const art = join(repo, 'packages/circuits/artifacts/noir')
const circuits = ['vault.json', 'vault.vk', 'crs.g1', 'crs.g2']
if (circuits.every((f) => existsSync(join(art, f)))) {
  mkdirSync(join(dist, 'circuits/noir'), { recursive: true })
  for (const f of circuits) cpSync(join(art, f), join(dist, 'circuits/noir', f))
} else if (release) throw new Error(`circuit files missing in ${art}: a release build must contain them`)
else console.warn(`! circuit files missing in ${art}: private send/unshield will fail (build the Noir circuit artifacts)`)

// ------------------------------------------------------------------ icons (placeholder logo rendered from BRAND colours)

const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16))

/** rounded square + ring, 4x supersampled. Replace by dropping real PNGs in static/icons/icon-<size>.png */
function renderIconPng(size: number): Buffer {
  const bg = hex(BRAND.colors.logoBg)
  const fg = hex(BRAND.colors.accent)
  const ss = 4
  const px = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    px[y * (size * 4 + 1)] = 0 // filter: none
    for (let x = 0; x < size; x++) {
      let a = 0, r = 0, g = 0, b = 0
      for (let sy = 0; sy < ss; sy++)
        for (let sx = 0; sx < ss; sx++) {
          const u = ((x + (sx + 0.5) / ss) / size) * 128
          const v = ((y + (sy + 0.5) / ss) / size) * 128
          // rounded rect, radius 28
          const dx = Math.max(28 - u, u - 100, 0), dy = Math.max(28 - v, v - 100, 0)
          if (dx * dx + dy * dy > 28 * 28) continue
          const d = Math.hypot(u - 64, v - 64)
          const c = Math.abs(d - 38) <= 8 ? fg : bg
          a++, r += c[0], g += c[1], b += c[2]
        }
      const o = y * (size * 4 + 1) + 1 + x * 4
      const n = ss * ss
      if (a) px.set([Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round((255 * a) / n)], o)
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr.set([8, 6, 0, 0, 0], 8) // 8-bit RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(px)), chunk('IEND', Buffer.alloc(0))])
}

const sizes = [16, 32, 48, 128]
for (const s of sizes) {
  const custom = join(here, 'static/icons', `icon-${s}.png`)
  if (release && !existsSync(custom)) throw new Error(`missing ${custom}: release builds ship the real logo`)
  writeFileSync(join(dist, 'icons', `icon-${s}.png`), existsSync(custom) ? readFileSync(custom) : renderIconPng(s))
}
const icons = Object.fromEntries(sizes.map((s) => [String(s), `icons/icon-${s}.png`]))
// the interface icon set's licence travels with the build (Phosphor Icons, MIT; src/popup/phosphor.ts)
cpSync(join(here, 'static/icons/PHOSPHOR-LICENSE.txt'), join(dist, 'icons/PHOSPHOR-LICENSE.txt'))

// ------------------------------------------------------------------ manifest

// the provider is offered to https:// sites; dev builds also to http:// on this computer (local development). The
// store package has no localhost match at all. The worker applies the same https rule (permissions.ts), so plain-http
// sites never even get the content script
// *.localhost (dev builds only): a third-party site on this computer, while plain localhost stands for the official one
const sites = store ? ['https://*/*'] : ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*', ...(dev ? ['http://*.localhost/*'] : [])]

/** "Load unpacked" installs get their id from this public key, so the id stays the same across installs and updates */
const devmodeKey = () => {
  const k = readFileSync(join(here, 'keys/devmode-public-key.txt'), 'utf8').trim()
  if (!/^MII[A-Za-z0-9+/=]+$/.test(k)) throw new Error('keys/devmode-public-key.txt is not a base64 SPKI public key')
  return k
}

const manifest = {
  manifest_version: 3,
  name: dev ? `${BRAND.name} (dev)` : BRAND.name,
  ...(devmode ? { key: devmodeKey() } : {}),
  short_name: BRAND.shortName,
  version: pkg.version,
  description: BRAND.description,
  minimum_chrome_version: '116',
  icons,
  action: { default_popup: 'popup.html', default_title: BRAND.name, default_icon: icons },
  background: { service_worker: 'background.js', type: 'module' },
  content_scripts: [
    { matches: sites, js: ['content.js'], run_at: 'document_start', all_frames: false },
    { matches: sites, js: ['inpage.js'], run_at: 'document_start', all_frames: false, world: 'MAIN' },
  ],
  // storage: encrypted vault + settings; unlimitedStorage: encrypted note / ticket store can outgrow the 10 MB quota;
  // alarms: auto-lock, phishing-list refresh, background ticket proving; offscreen: multithreaded prover;
  // idle: lock when the computer locks. Justifications for the stores: store/permissions-justification.md
  // sidePanel: the wallet pinned next to the page (menu "Open in side panel", Settings "Open Sotto in")
  permissions: ['storage', 'unlimitedStorage', 'alarms', 'offscreen', 'idle', 'sidePanel'],
  side_panel: { default_path: 'sidepanel.html' },
  // no host_permissions: RPCs, the phishing lists and our services answer with CORS; nothing is injected beyond the
  // provider, and no web_accessible_resources (sites cannot probe for the extension's files)
  content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
  // cross-origin isolation for extension pages (SharedArrayBuffer in the offscreen prover, needed by bb.js threads)
  cross_origin_embedder_policy: { value: 'require-corp' },
  cross_origin_opener_policy: { value: 'same-origin' },
}
writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2))
console.log(`built ${dist}${live ? ` (dev, live mainnet services: ${Object.values(liveServices ?? {}).join(' ')})` : dev ? ' (dev)' : store ? ' (store)' : devmode ? ' (devmode, fixed id)' : ''}${localDeployment ? ' with local anvil deployment' : ''}`)
