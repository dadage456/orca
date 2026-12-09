#!/usr/bin/env node
// Swaps node_modules/electron/dist for the community Electron 45.6.0 rebuild that runs on macOS 12 (Monterey).
// Upstream 45.6.x binaries ship minos 13.0; this third-party rebuild is pinned by SHA-256 and verified below.
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { compareVersions, maxMinos } = require('./verify-macos12-floor.cjs')

const ELECTRON_VERSION = '45.6.0'
const MINIMUM_MACOS = '12.0'
const ARCHIVE_URL =
  'https://github.com/amstel8/legacy-brave-electron-opengl/releases/download/electron-v45.6.0-macos12-x64/electron-v45.6.0-macos12-darwin-x64.zip'
const ARCHIVE_SHA256 = '2ba1aeb6a66533870934391e080dd51e6466072d48931e83365009be179a4e1d'

const electronDir = join(__dirname, '..', '..', '..', '..', 'node_modules', 'electron')
const distDir = join(electronDir, 'dist')

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function plistValue(plistPath, key) {
  return execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plistPath], {
    encoding: 'utf8'
  }).trim()
}

// Highest floor in LC_BUILD_VERSION / LC_VERSION_MIN_MACOSX comes from verify-macos12-floor.cjs (maxMinos).

async function downloadArchive(url, destination) {
  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      writeFileSync(destination, Buffer.from(await response.arrayBuffer()))
      return
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, attempt * 5000))
    }
  }
  throw new Error(`download failed after 3 attempts: ${lastError.message}`)
}

function alreadyActive() {
  const versionFile = join(distDir, 'version')
  const plist = join(distDir, 'Electron.app', 'Contents', 'Info.plist')
  if (!existsSync(versionFile) || !existsSync(plist)) return false
  if (readFileSync(versionFile, 'utf8').trim() !== ELECTRON_VERSION) return false
  return plistValue(plist, 'LSMinimumSystemVersion') === MINIMUM_MACOS
}

async function main() {
  if (!existsSync(join(electronDir, 'package.json'))) {
    throw new Error('node_modules/electron is missing; run pnpm install first')
  }
  if (alreadyActive()) {
    console.log(
      `[use-macos12-electron] dist already Electron ${ELECTRON_VERSION} (macOS ${MINIMUM_MACOS})`
    )
    return
  }
  const workDir = mkdtempSync(join(tmpdir(), 'orca-macos12-electron-'))
  const archivePath = join(workDir, 'electron.zip')
  console.log(`[use-macos12-electron] downloading ${ARCHIVE_URL}`)
  await downloadArchive(ARCHIVE_URL, archivePath)
  const digest = sha256File(archivePath)
  if (digest !== ARCHIVE_SHA256) {
    throw new Error(`archive sha256 mismatch: got ${digest}, expected ${ARCHIVE_SHA256}`)
  }
  const extractDir = join(workDir, 'dist')
  execFileSync('/usr/bin/unzip', ['-qo', archivePath, '-d', extractDir])
  const extractedVersion = readFileSync(join(extractDir, 'version'), 'utf8').trim()
  if (extractedVersion !== ELECTRON_VERSION) {
    throw new Error(`archive version file says ${extractedVersion}, expected ${ELECTRON_VERSION}`)
  }
  const extractedPlist = join(extractDir, 'Electron.app', 'Contents', 'Info.plist')
  if (plistValue(extractedPlist, 'LSMinimumSystemVersion') !== MINIMUM_MACOS) {
    throw new Error('archive Electron.app does not declare the macOS 12 floor')
  }
  const framework = join(
    extractDir,
    'Electron.app',
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Electron Framework'
  )
  const frameworkMinos = maxMinos(framework)
  if (frameworkMinos === null || compareVersions(frameworkMinos, MINIMUM_MACOS) > 0) {
    throw new Error(
      `archive Electron Framework minos is ${frameworkMinos}, expected <= ${MINIMUM_MACOS}`
    )
  }
  rmSync(distDir, { recursive: true, force: true })
  execFileSync('/bin/mv', [extractDir, distDir])
  const expectedExecutable = 'Electron.app/Contents/MacOS/Electron'
  const pathFile = join(electronDir, 'path.txt')
  if (!existsSync(pathFile) || readFileSync(pathFile, 'utf8').trim() !== expectedExecutable) {
    writeFileSync(pathFile, expectedExecutable)
  }
  const booted = execFileSync(join(distDir, 'Electron.app', 'Contents', 'MacOS', 'Electron'), [
    '--version'
  ])
    .toString()
    .trim()
  if (!booted.startsWith('v')) throw new Error(`swapped dist failed to boot: ${booted}`)
  rmSync(workDir, { recursive: true, force: true })
  console.log(
    `[use-macos12-electron] active: ${booted} on macOS >= ${MINIMUM_MACOS} (sha256 ${ARCHIVE_SHA256.slice(0, 12)}…)`
  )
}

main().catch((error) => {
  console.error(`[use-macos12-electron] ${error.message}`)
  process.exit(1)
})
