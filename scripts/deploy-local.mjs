#!/usr/bin/env node
/**
 * Local DSH Profile deployer for `dsh-session-bridge`.
 *
 * Inspects `~/.dsh/profiles/<profile>/node_modules/dsh-session-bridge`, creates
 * a timestamped backup of the previously installed `lib/` + `package.json`, and
 * syncs the newly built artifacts (`lib/`, `client/`, `package.json`,
 * `cordis.patch.yml`, `dsh.plugin.json`) into the profile so restarting DSH
 * (or toggling the plugin in Settings -> Plugins) activates the modified build
 * immediately without fighting pnpm 11's 24h `minimumReleaseAge` registry gate.
 *
 * Usage:
 *   node scripts/deploy-local.mjs [--profile desktop] [--dry-run]
 */
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const profileIdx = argv.indexOf('--profile')
const profile = profileIdx !== -1 && argv[profileIdx + 1] ? argv[profileIdx + 1] : 'desktop'
const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')

const targetDir = join(dshHome, 'profiles', profile, 'node_modules', 'dsh-session-bridge')
const builtEntry = join(ROOT, 'lib', 'index.js')

if (!existsSync(builtEntry)) {
  console.error(`Missing built bundle: ${builtEntry}\nRun "pnpm build" first.`)
  process.exit(1)
}

if (!existsSync(targetDir)) {
  console.error(`Target plugin directory does not exist: ${targetDir}`)
  process.exit(1)
}

const srcPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
let prevVersion = 'unknown'
try {
  prevVersion = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')).version ?? 'unknown'
} catch {
  // ignore
}

const itemsToSync = [
  'lib',
  'client',
  'package.json',
  'cordis.patch.yml',
  'dsh.plugin.json',
]

console.log(`Source repo   : ${ROOT} (v${srcPkg.version})`)
console.log(`Target profile: ${profile} -> ${targetDir} (currently v${prevVersion})`)
console.log(`Mode          : ${dryRun ? 'DRY RUN (no files modified)' : 'APPLY'}`)

if (!dryRun) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = join(dshHome, 'profiles', profile, '.plugin-manager', `backup-dsh-session-bridge-${prevVersion}-${stamp}`)
  mkdirSync(backupDir, { recursive: true })
  for (const name of ['lib', 'client', 'package.json', 'cordis.patch.yml', 'dsh.plugin.json']) {
    const existing = join(targetDir, name)
    if (existsSync(existing)) {
      cpSync(existing, join(backupDir, name), { recursive: true, force: true })
    }
  }
  console.log(`Backup saved  : ${backupDir}`)

  for (const name of itemsToSync) {
    const from = join(ROOT, name)
    const to = join(targetDir, name)
    if (existsSync(from)) {
      cpSync(from, to, { recursive: true, force: true })
      console.log(`  synced ${name}`)
    }
  }
  console.log('\nDone! Restart DSH NEXT (or toggle dsh-session-bridge off/on in Settings -> Plugins) to load the new bundle.')
}
