#!/usr/bin/env node
// Packaging gate: every Mach-O in the .app must target macOS 12. Runtime-gated helpers are skipped —
// Orca Agents.app ships the 13.5 pinned Node (daemon forks on older macOS), orcad-template serves SSH hosts.
// macOS counterpart of verify-linux-glibc-floor.cjs; usage: node verify-macos12-floor.cjs <path-to-Orca.app>
const { execFileSync } = require('node:child_process')
const { closeSync, lstatSync, openSync, readSync, readdirSync } = require('node:fs')
const { join, relative } = require('node:path')

const MINIMUM_MACOS = '12.0'
// serve-sim's prebuilt iOS-simulator helpers only load inside its spawned CLI; the emulator
// feature needs macOS 14+ Simulator APIs and fails there on older hosts (documented limitation).
const RUNTIME_GATED_SUBSTRINGS = ['Orca Agents.app', 'orcad-template', 'serve-sim']
const MACH_O_MAGICS = new Set([
  0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xbebafeca, 0xbfbafeca
])
const LC_BUILD_VERSION = 0x32
const LC_VERSION_MIN_MACOSX = 0x24

function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) {
      return diff < 0 ? -1 : 1
    }
  }
  return 0
}

function isMachO(filePath) {
  let fd
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      return false
    }
    fd = openSync(filePath, 'r')
    const header = Buffer.alloc(4)
    if (readSync(fd, header, 0, 4, 0) !== 4) {
      return false
    }
    return MACH_O_MAGICS.has(header.readUInt32LE(0))
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

function collectMachOBinaries(rootDir) {
  const binaries = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue
      }
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && isMachO(fullPath)) {
        binaries.push(fullPath)
      }
    }
  }
  walk(rootDir)
  return binaries.sort()
}

function decodeMinos(packed) {
  return `${packed >> 16}.${(packed >> 8) & 0xff}.${packed & 0xff}`
}

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length)
  let total = 0
  while (total < length) {
    const read = readSync(fd, buffer, total, length - total, position + total)
    if (read === 0) {
      return null
    }
    total += read
  }
  return buffer
}

// Highest minos/version floor across the load commands of one Mach slice.
// LC_BUILD_VERSION packs minos at +12 (cmd, cmdsize, platform, minos); LC_VERSION_MIN_MACOSX packs it at +8.
function minosInMachSlice(fd, base) {
  const header = readAt(fd, base, 32)
  if (header === null) {
    return null
  }
  const is64 = header.readUInt32LE(0) === 0xfeedfacf
  const commandCount = header.readUInt32LE(16)
  let offset = base + (is64 ? 32 : 28)
  let max = null
  for (let i = 0; i < commandCount; i += 1) {
    const command = readAt(fd, offset, 16)
    if (command === null) {
      break
    }
    const cmd = command.readUInt32LE(0)
    const cmdSize = command.readUInt32LE(4)
    if (cmdSize <= 0) {
      break
    }
    if (cmd === LC_BUILD_VERSION || cmd === LC_VERSION_MIN_MACOSX) {
      const packed = command.readUInt32LE(cmd === LC_BUILD_VERSION ? 12 : 8)
      const minos = decodeMinos(packed)
      if (max === null || compareVersions(minos, max) > 0) {
        max = minos
      }
    }
    offset += cmdSize
  }
  return max
}

// Parsed straight from the Mach-O load commands — the macOS 12 otool wrapper mangles paths containing "(".
function maxMinos(machoPath) {
  const fd = openSync(machoPath, 'r')
  try {
    const magic = readAt(fd, 0, 8)
    if (magic === null) {
      return null
    }
    const magicLE = magic.readUInt32LE(0)
    if (magicLE === 0xfeedface || magicLE === 0xfeedfacf) {
      return minosInMachSlice(fd, 0)
    }
    if (magicLE === 0xbebafeca || magicLE === 0xbfbafeca) {
      // Fat header fields are big-endian; 20-byte arch entries (FAT64: 32).
      const isFat64 = magicLE === 0xbfbafeca
      const fatHeader = readAt(fd, 0, 8)
      if (fatHeader === null) {
        return null
      }
      const entryCount = fatHeader.readUInt32BE(4)
      const entrySize = isFat64 ? 32 : 20
      let max = null
      for (let i = 0; i < entryCount; i += 1) {
        const entry = readAt(fd, 8 + i * entrySize, entrySize)
        if (entry === null) {
          break
        }
        const sliceOffset = isFat64 ? Number(entry.readBigUInt64BE(8)) : entry.readUInt32BE(8)
        const minos = minosInMachSlice(fd, sliceOffset)
        if (minos !== null && (max === null || compareVersions(minos, max) > 0)) {
          max = minos
        }
      }
      return max
    }
    return null
  } finally {
    closeSync(fd)
  }
}

function verifyMacos12Floor(appPath, { minimumMacos = MINIMUM_MACOS } = {}) {
  const declared = execFilePlutil(appPath)
  if (compareVersions(declared, minimumMacos) > 0) {
    throw new Error(`Info.plist LSMinimumSystemVersion is ${declared}, expected <= ${minimumMacos}`)
  }
  const binaries = collectMachOBinaries(appPath)
  const offenders = []
  let gated = 0
  for (const binary of binaries) {
    const relPath = relative(appPath, binary)
    if (RUNTIME_GATED_SUBSTRINGS.some((token) => relPath.includes(token))) {
      gated += 1
      continue
    }
    const minos = maxMinos(binary)
    if (minos !== null && compareVersions(minos, minimumMacos) > 0) {
      offenders.push({ relPath, minos })
    }
  }
  if (offenders.length > 0) {
    const detail = offenders.map(({ relPath, minos }) => `  ${relPath} needs ${minos}`).join('\n')
    throw new Error(
      `[verify-macos12-floor] ${offenders.length} of ${binaries.length} bundled binaries will not load on macOS ${minimumMacos}:\n${detail}\nRebuild them against MACOSX_DEPLOYMENT_TARGET="${minimumMacos}", or add a runtime-gated allowlist entry.`
    )
  }
  console.log(
    `[verify-macos12-floor] OK — ${binaries.length - gated} Mach-O binaries meet macOS ${minimumMacos}${gated > 0 ? `; ${gated} runtime-gated helpers skipped` : ''}`
  )
}

function execFilePlutil(appPath) {
  return execFileSync(
    '/usr/bin/plutil',
    [
      '-extract',
      'LSMinimumSystemVersion',
      'raw',
      '-o',
      '-',
      join(appPath, 'Contents', 'Info.plist')
    ],
    { encoding: 'utf8' }
  ).trim()
}

if (process.argv[1] && require.resolve(process.argv[1]) === __filename) {
  const appPath = process.argv[2]
  if (!appPath) {
    console.error('usage: node verify-macos12-floor.cjs <path-to-Orca.app>')
    process.exit(1)
  }
  try {
    verifyMacos12Floor(appPath)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}

module.exports = {
  MINIMUM_MACOS,
  compareVersions,
  collectMachOBinaries,
  maxMinos,
  verifyMacos12Floor
}
