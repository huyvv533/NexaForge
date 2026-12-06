#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * NexaForge Deterministic Dry-Run Release Packager
 *
 * Produces a reproducible POSIX ustar `.tar.gz` bundle, canonical `release-manifest.json`,
 * and `SHA256SUMS.txt` without ever publishing to npm or GitHub Releases automatically.
 * Human maintainer approval is strictly required prior to any external publication.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseArgs(argv) {
  let outDir = path.join(rootDir, 'dist-release');
  let tag = '';
  let versionOverride = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out-dir' && i + 1 < argv.length) {
      outDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--out-dir=')) {
      outDir = path.resolve(arg.slice('--out-dir='.length));
    } else if (arg === '--tag' && i + 1 < argv.length) {
      tag = argv[++i];
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    } else if (arg === '--version-override' && i + 1 < argv.length) {
      versionOverride = argv[++i];
    } else if (arg.startsWith('--version-override=')) {
      versionOverride = arg.slice('--version-override='.length);
    }
  }
  return { outDir, tag, versionOverride };
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function collectFilesRecursive(baseDir, relPrefix, out) {
  if (!fs.existsSync(baseDir)) return;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.DS_Store') continue;
    const full = path.join(baseDir, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFilesRecursive(full, rel, out);
    } else if (entry.isFile()) {
      out.push({ relPath: rel, fullPath: full });
    }
  }
}

function encodeOctalField(value, length) {
  const octal = value.toString(8).padStart(length - 1, '0');
  return `${octal}\0`;
}

function writeAsciiField(buf, offset, maxLen, text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > maxLen) {
    throw new Error(`USTAR field overflow (${bytes.length} > ${maxLen}): ${text}`);
  }
  bytes.copy(buf, offset);
}

function createUstarHeader(archivePath, byteLength, executable) {
  const header = Buffer.alloc(512, 0);
  let name = archivePath;
  let prefix = '';

  if (Buffer.byteLength(archivePath, 'utf8') > 100) {
    const slashIdx = archivePath.lastIndexOf('/');
    if (slashIdx <= 0) {
      throw new Error(`Archive entry path exceeds 100 bytes without directory prefix: ${archivePath}`);
    }
    prefix = archivePath.slice(0, slashIdx);
    name = archivePath.slice(slashIdx + 1);
    if (Buffer.byteLength(prefix, 'utf8') > 155 || Buffer.byteLength(name, 'utf8') > 100) {
      throw new Error(`Archive entry path exceeds POSIX ustar 255-byte limit: ${archivePath}`);
    }
  }

  const mode = executable ? 0o755 : 0o644;
  writeAsciiField(header, 0, 100, name);
  writeAsciiField(header, 100, 8, encodeOctalField(mode, 8));
  writeAsciiField(header, 108, 8, encodeOctalField(0, 8)); // uid = 0
  writeAsciiField(header, 116, 8, encodeOctalField(0, 8)); // gid = 0
  writeAsciiField(header, 124, 12, encodeOctalField(byteLength, 12));
  writeAsciiField(header, 136, 12, encodeOctalField(0, 12)); // deterministic mtime = 0 (1970-01-01T00:00:00Z)
  header.fill(0x20, 148, 156); // placeholder spaces for checksum calculation
  header[156] = '0'.charCodeAt(0); // regular file typeflag '0'
  writeAsciiField(header, 257, 6, 'ustar\0');
  writeAsciiField(header, 263, 2, '00');
  writeAsciiField(header, 265, 32, 'root');
  writeAsciiField(header, 297, 32, 'root');
  if (prefix) {
    writeAsciiField(header, 345, 155, prefix);
  }

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i];
  }
  const chkOctal = checksum.toString(8).padStart(6, '0');
  writeAsciiField(header, 148, 6, chkOctal);
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildDeterministicTarGz(archiveRootName, virtualEntries) {
  const sorted = [...virtualEntries].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const chunks = [];

  for (const entry of sorted) {
    const archivePath = `${archiveRootName}/${entry.relPath}`;
    const header = createUstarHeader(archivePath, entry.buffer.length, entry.executable);
    chunks.push(header);
    chunks.push(entry.buffer);
    const remainder = entry.buffer.length % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }

  // Two 512-byte zero blocks mark end-of-archive in POSIX tar
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuffer = Buffer.concat(chunks);

  const gzipped = zlib.gzipSync(tarBuffer, { level: 9 });
  // Normalize RFC 1952 gzip header bytes 4..7 (MTIME=0) and byte 9 (OS=3 Unix) for cross-OS determinism
  if (gzipped.length >= 10 && gzipped[0] === 0x1f && gzipped[1] === 0x8b) {
    gzipped[4] = 0;
    gzipped[5] = 0;
    gzipped[6] = 0;
    gzipped[7] = 0;
    gzipped[9] = 0x03;
  }
  return gzipped;
}

const { outDir, tag, versionOverride } = parseArgs(process.argv.slice(2));
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const rawVersion = (
  versionOverride.trim() ||
  (tag.startsWith('v') ? tag.slice(1) : '') ||
  String(rootPkg.version)
).replace(/^v/, '');

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(rawVersion)) {
  console.error(`Invalid semantic version for release bundle: "${rawVersion}"`);
  process.exit(1);
}

// Verify critical built artifacts exist before packaging
const requiredBuiltArtifacts = [
  'apps/cli/dist/bin.js',
  'apps/desktop/dist/bin.js',
  'apps/web/dist/index.html',
];
for (const reqRel of requiredBuiltArtifacts) {
  if (!fs.existsSync(path.join(rootDir, reqRel))) {
    console.error(`Missing built artifact '${reqRel}'. Run 'pnpm -r build' before packaging.`);
    process.exit(1);
  }
}

const fileList = [];
const optionalRootDocs = [
  'LICENSE',
  'SECURITY.md',
  'ROADMAP.md',
  'README.md',
  'README.vi.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'SUPPORT.md',
  'THIRD_PARTY_NOTICES.md',
  'package.json',
  'pnpm-workspace.yaml',
];

for (const docName of optionalRootDocs) {
  const full = path.join(rootDir, docName);
  if (fs.existsSync(full) && fs.statSync(full).isFile()) {
    fileList.push({ relPath: docName, fullPath: full });
  }
}

for (const assetDir of ['skills', 'workflows', 'benchmarks']) {
  collectFilesRecursive(path.join(rootDir, assetDir), assetDir, fileList);
}

const workspacePackages = [];
for (const group of ['packages', 'adapters', 'apps']) {
  const groupDir = path.join(rootDir, group);
  if (!fs.existsSync(groupDir)) continue;
  const subdirs = fs
    .readdirSync(groupDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const sub of subdirs) {
    const pkgDir = path.join(groupDir, sub.name);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    workspacePackages.push({
      name: pkgJson.name,
      version: pkgJson.version,
      license: pkgJson.license,
      path: `${group}/${sub.name}`,
    });
    fileList.push({
      relPath: `${group}/${sub.name}/package.json`,
      fullPath: pkgJsonPath,
    });
    collectFilesRecursive(path.join(pkgDir, 'dist'), `${group}/${sub.name}/dist`, fileList);
  }
}

fileList.sort((a, b) => a.relPath.localeCompare(b.relPath));

const virtualEntries = fileList.map((item) => {
  const rawBuf = fs.readFileSync(item.fullPath);
  const ext = path.extname(item.relPath).toLowerCase();
  const isText = ['.json', '.md', '.yaml', '.yml', '.js', '.mjs', '.cjs', '.css', '.html', ''].includes(
    ext,
  );
  // Normalize CRLF -> LF on text files so tarballs built on Windows, Linux, and macOS match byte-for-byte
  const normalizedBuf = isText
    ? Buffer.from(rawBuf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
    : rawBuf;
  const executable = item.relPath.endsWith('/dist/bin.js');
  return {
    relPath: item.relPath,
    buffer: normalizedBuf,
    sizeBytes: normalizedBuf.length,
    sha256: sha256Buffer(normalizedBuf),
    executable,
  };
});

const manifestObj = {
  schemaVersion: 1,
  product: 'nexaforge',
  version: rawVersion,
  license: 'Apache-2.0',
  nodeEngine: rootPkg.engines?.node ?? '>=24.0.0',
  packageManager: rootPkg.packageManager ?? 'pnpm@9.15.9',
  releasePolicy: {
    dryRun: true,
    autoPublish: false,
    requiresHumanApproval: true,
  },
  workspacePackages,
  fileCount: virtualEntries.length + 1,
  files: virtualEntries.map((e) => ({
    path: e.relPath,
    sizeBytes: e.sizeBytes,
    sha256: e.sha256,
  })),
};

const manifestBuffer = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');
const manifestSha256 = sha256Buffer(manifestBuffer);

const archiveEntries = [
  ...virtualEntries,
  {
    relPath: 'release-manifest.json',
    buffer: manifestBuffer,
    sizeBytes: manifestBuffer.length,
    sha256: manifestSha256,
    executable: false,
  },
];

const archiveRootName = `nexaforge-v${rawVersion}`;
const tarballFileName = `${archiveRootName}-bundle.tar.gz`;
const tarballBuffer = buildDeterministicTarGz(archiveRootName, archiveEntries);
const tarballSha256 = sha256Buffer(tarballBuffer);

fs.mkdirSync(outDir, { recursive: true });

const tarballOutPath = path.join(outDir, tarballFileName);
const manifestOutPath = path.join(outDir, 'release-manifest.json');
const checksumsOutPath = path.join(outDir, 'SHA256SUMS.txt');

fs.writeFileSync(tarballOutPath, tarballBuffer);
fs.writeFileSync(manifestOutPath, manifestBuffer);

const checksumsContent =
  `${tarballSha256}  ${tarballFileName}\n` + `${manifestSha256}  release-manifest.json\n`;
fs.writeFileSync(checksumsOutPath, checksumsContent, 'utf8');

// Self-verify written artifacts against SHA256SUMS.txt
for (const line of checksumsContent.trim().split('\n')) {
  const [expectedHash, fileName] = line.split('  ');
  const actualHash = sha256Buffer(fs.readFileSync(path.join(outDir, fileName)));
  if (actualHash !== expectedHash) {
    console.error(`Checksum self-verification FAILED for ${fileName}`);
    process.exit(1);
  }
}

console.log(
  JSON.stringify(
    {
      ok: true,
      dryRun: true,
      autoPublish: false,
      requiresHumanApproval: true,
      version: rawVersion,
      outDir,
      tarball: tarballFileName,
      tarballSizeBytes: tarballBuffer.length,
      tarballSha256,
      manifestSha256,
      packagedWorkspacePackages: workspacePackages.length,
      packagedFiles: archiveEntries.length,
    },
    null,
    2,
  ),
);
