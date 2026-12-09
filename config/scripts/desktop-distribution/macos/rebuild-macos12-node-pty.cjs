// Fork: node-pty 1.1.0 ships prebuilt darwin binaries with a 13.0 floor; rebuild them from
// source at the Monterey floor via the package's own npm_config_build_from_source switch.
const { spawnSync } = require('node:child_process')
const { existsSync, realpathSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const {
  MINIMUM_MACOS,
  collectMachOBinaries,
  compareVersions,
  maxMinos
} = require('./verify-macos12-floor.cjs')

function rebuildNodePtyFromSource(packageDir) {
  const prebuild = spawnSync(process.execPath, [join('scripts', 'prebuild.js')], {
    cwd: packageDir,
    env: { ...process.env, npm_config_build_from_source: 'true' },
    stdio: 'inherit'
  })
  if (prebuild.status === 0 || existsSync(join(packageDir, 'prebuilds'))) {
    throw new Error(
      '[rebuild-macos12-node-pty] prebuild.js kept its 13.0 binaries; refusing to package them'
    )
  }
  const gypBin = require.resolve('node-gyp/bin/node-gyp.js', { paths: [packageDir, process.cwd()] })
  const rebuild = spawnSync(process.execPath, [gypBin, 'rebuild'], {
    cwd: packageDir,
    env: process.env,
    stdio: 'inherit'
  })
  if (rebuild.status !== 0) {
    throw new Error(`[rebuild-macos12-node-pty] node-gyp rebuild exited with ${rebuild.status}`)
  }
  // node-gyp-build prefers ABI-tagged copies over build/Release; only the fresh binary may load.
  rmSync(join(packageDir, 'bin'), { recursive: true, force: true })
}

function verifyRebuiltFloors(packageDir) {
  const binaries = collectMachOBinaries(packageDir)
  if (binaries.length === 0) {
    throw new Error('[rebuild-macos12-node-pty] no Mach-O binaries after the source rebuild')
  }
  const offenders = binaries
    .map((path) => ({ path, minos: maxMinos(path) }))
    .filter(({ minos }) => compareVersions(minos, MINIMUM_MACOS) > 0)
  if (offenders.length > 0) {
    const lines = offenders.map(({ path, minos }) => `  ${path} needs ${minos}`)
    throw new Error(
      `[rebuild-macos12-node-pty] binaries still above ${MINIMUM_MACOS}:\n${lines.join('\n')}`
    )
  }
  console.log(
    `[rebuild-macos12-node-pty] OK — ${binaries.length} binary(ies) rebuilt at the ${MINIMUM_MACOS} floor`
  )
}

function main() {
  const packageDir = realpathSync(join(process.cwd(), 'node_modules', 'node-pty'))
  rebuildNodePtyFromSource(packageDir)
  verifyRebuiltFloors(packageDir)
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
