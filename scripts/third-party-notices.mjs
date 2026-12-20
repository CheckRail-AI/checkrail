// Writes the third-party notices a built artifact ships: THIRD_PARTY_NOTICES.md (the
// vendored notices) followed by the license files of the npm packages it ships and, with
// --cargo, of every Rust crate linked into the binary.
//
//   node scripts/third-party-notices.mjs --installed --out THIRD_PARTY_NOTICES.txt
//   node scripts/third-party-notices.mjs --workspace apps/admin [--cargo apps/desktop/src-tauri] --out …
//
// --installed lists every package installed in this tree: for an image that ships its
// node_modules as installed. --workspace lists the production closure of a workspace in
// package-lock.json (dependencies, optional and required peer dependencies, never
// devDependencies): for an artifact a bundler builds from it, a superset of what it keeps.
// Reads package-lock.json and node_modules in the current directory: run it after `npm ci`.
// The vendored notices are read next to this script, at ../THIRD_PARTY_NOTICES.md.
// ponytail: no license-checker dependency. A package not installed on this host (another
// platform's optional binary) is not shipped from it and is skipped.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// License and notice files, not code or data that happens to share the name (license.js).
export const LICENSE_FILE = /^(licen[sc]e|unlicense|copying|notice)(?!.*\.(?:[cm]?[jt]sx?|json|ya?ml|toml|map)$)/i

/** Lock locations (`node_modules/a/node_modules/b`) reachable from `starts` without devDependencies. */
export function npmClosure(lockPackages, starts) {
  const seen = new Set()
  const out = new Set()
  const resolveDep = (from, name) => {
    // Node's lookup: <from>/node_modules/<name>, then each parent directory's.
    const parts = from ? from.split('/') : []
    for (let i = parts.length; i >= 0; i--) {
      const loc = [...parts.slice(0, i), 'node_modules', name].join('/')
      if (lockPackages[loc]) return loc
    }
    return null
  }
  const visit = (loc) => {
    let entry = lockPackages[loc]
    if (entry?.link) {
      loc = entry.resolved
      entry = lockPackages[loc]
    }
    if (!entry || seen.has(loc)) return
    seen.add(loc)
    // Workspace packages are this repository's own code, covered by its LICENSE files.
    if (loc.includes('node_modules/')) out.add(loc)
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(entry[field] ?? {})) {
        // npm installs an optional peer only when something else depends on it.
        if (field === 'peerDependencies' && entry.peerDependenciesMeta?.[name]?.optional) continue
        const dep = resolveDep(loc, name)
        if (dep) visit(dep)
      }
    }
  }
  for (const start of starts) visit(start)
  return [...out].sort()
}

function licenseTexts(dir) {
  if (!existsSync(dir)) return null
  return readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8').trim())
    .filter(Boolean) // an empty file falls back to the declared license
}

/** Crates linked into the binary built from `manifestDir`: normal deps, minus proc-macros. */
function cargoCrates(manifestDir) {
  // The bundle is built for the host, so only the host platform's crates are linked.
  const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (\S+)/m)[1]
  const meta = JSON.parse(
    execFileSync(
      'cargo',
      ['metadata', '--format-version', '1', '--locked', '--filter-platform', host, '--manifest-path', join(manifestDir, 'Cargo.toml')],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    ),
  )
  const pkgs = new Map(meta.packages.map((p) => [p.id, p]))
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]))
  const seen = new Set()
  const out = []
  const visit = (id) => {
    if (seen.has(id)) return
    seen.add(id)
    const pkg = pkgs.get(id)
    if (pkg.targets.some((t) => t.kind.includes('proc-macro'))) return
    if (pkg.source) out.push(pkg) // source null: this repository's own crate
    for (const dep of nodes.get(id).deps) {
      if (dep.dep_kinds.some((k) => k.kind === null)) visit(dep.pkg)
    }
  }
  visit(meta.resolve.root)
  return out
}

function main(argv) {
  const root = process.cwd()
  const args = { installed: false, workspace: [], cargo: [], out: null }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '')
    if (key === 'installed') args.installed = true
    else if (key in args && argv[i + 1] !== undefined) {
      if (Array.isArray(args[key])) args[key].push(argv[++i])
      else args[key] = argv[++i]
    } else throw new Error(`Unknown or incomplete argument: ${argv[i]}`)
  }
  if (!args.out || args.installed === (args.workspace.length > 0)) {
    throw new Error('Usage: third-party-notices.mjs (--installed | --workspace <dir>…) [--cargo <dir>] --out <file>')
  }

  const entries = [] // { name, license, texts }
  const listed = new Set() // one entry per name@version, however many copies npm installed
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages
  for (const loc of args.workspace) if (!lock[loc]) throw new Error(`Not a workspace in package-lock.json: ${loc}`)
  const locs = args.installed
    ? Object.keys(lock).filter((loc) => loc.includes('node_modules/') && !lock[loc].link)
    : npmClosure(lock, args.workspace)
  for (const loc of locs) {
    const texts = licenseTexts(join(root, loc))
    if (!texts) continue // not installed on this host, so not shipped from it
    const name = `${loc.slice(loc.lastIndexOf('node_modules/') + 'node_modules/'.length)}@${lock[loc].version}`
    if (listed.has(name)) continue
    listed.add(name)
    entries.push({ name, license: lock[loc].license, texts })
  }
  for (const dir of args.cargo) {
    for (const crate of cargoCrates(resolve(root, dir))) {
      const dir = dirname(crate.manifest_path)
      const texts = licenseTexts(dir) ?? []
      // A crate may name its license file in Cargo.toml (`license-file`) instead of using a usual name.
      if (!texts.length && crate.license_file && existsSync(join(dir, crate.license_file))) {
        const text = readFileSync(join(dir, crate.license_file), 'utf8').trim()
        if (text) texts.push(text)
      }
      entries.push({ name: `${crate.name}@${crate.version} (Rust crate)`, license: crate.license, texts })
    }
  }

  // Many packages share one license text verbatim: print each text once, under its users.
  const byText = new Map()
  const declaredOnly = []
  for (const e of entries) {
    if (!e.texts.length) {
      declaredOnly.push(`${e.name}: ${e.license ?? 'no license declared'}`)
      continue
    }
    const key = e.texts.join('\n\n')
    if (!byText.has(key)) byText.set(key, [])
    byText.get(key).push(e.name)
  }
  const rule = '-'.repeat(78)
  const sections = [...byText].map(([text, names]) => `${rule}\n${names.sort().join('\n')}\n\n${text}\n`)
  if (declaredOnly.length) {
    sections.push(`${rule}\nThese packages ship no license file; their declared license applies:\n\n${declaredOnly.sort().join('\n')}\n`)
  }
  const head = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'THIRD_PARTY_NOTICES.md'), 'utf8').trim()
  writeFileSync(
    resolve(root, args.out),
    `${head}\n\n${rule}\nTHIRD-PARTY PACKAGES (${entries.length}), generated from package-lock.json${args.cargo.length ? ' and Cargo.lock' : ''}\n\n${sections.join('\n')}`,
  )
  console.log(`Wrote ${args.out}: ${entries.length} packages, ${byText.size} distinct license texts`)
}

// realpath: Node resolves symlinks in import.meta.url (macOS /tmp is /private/tmp).
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2))
}
