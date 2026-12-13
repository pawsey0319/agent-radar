#!/usr/bin/env python3
"""Build a frozen, offline PRE-SIGN input bundle on macOS. No signing, launch or upload."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile


MACH = {'app': 'MacOS/AgentRadar', 'node': 'Resources/node/bin/node',
        'addon': 'Resources/runtime/src/writer-lock.node'}
DEFAULT_ENV = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LANG': 'C', 'LC_ALL': 'C'}
SHA = re.compile(r'[0-9a-f]{64}')
FILE = re.compile(r'[A-Za-z0-9_+.-]+(?:/[A-Za-z0-9_+.-]+)*')
OS_VERSION = re.compile(r'[1-9][0-9]{0,2}\.[0-9]{1,2}(?:\.[0-9]{1,2})?')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def normalized_version(text):
    parts = tuple(int(n) for n in text.split('.'))
    return parts + (0,) * (3 - len(parts))


def digest(filename):
    obj = hashlib.sha256()
    with filename.open('rb') as fd:
        for block in iter(lambda: fd.read(1024 * 1024), b''):
            obj.update(block)
    return obj.hexdigest()


def manifest(filename, expected_sha):
    require(SHA.fullmatch(expected_sha), 'expected lowercase SHA-256 for manifest')
    raw = filename.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == expected_sha, 'manifest digest mismatch')
    rows = {}
    for row in raw.decode('ascii').splitlines():
        sha, separator, name = row.partition('  ')
        name = name.removeprefix('./')
        require(separator and SHA.fullmatch(sha) and FILE.fullmatch(name) and
                all(part not in {'.', '..'} for part in name.split('/')) and name not in rows,
                'invalid/duplicate manifest entry')
        rows[name] = sha
    require(rows, 'empty manifest')
    return rows


def checked_root(path):
    full = Path(os.path.abspath(path))
    require(full.is_dir() and full.resolve(strict=True) == full, 'input root must be a real directory, no symlink ancestors')
    return full


def tree(root):
    entries = {}
    for base, dirs, files in os.walk(root, followlinks=False):
        for name in dirs:
            require(stat.S_ISDIR((Path(base) / name).lstat().st_mode), 'non-directory/symlink in input tree')
        for name in files:
            path = Path(base) / name
            info = path.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'non-regular/hardlinked file in tree')
            rel = path.relative_to(root).as_posix()
            require(rel.casefold() not in entries, 'case-colliding input paths')
            entries[rel.casefold()] = rel
    return sorted(entries.values())


def copy_checked(source, target, entries):
    require(tree(source) == sorted(entries), 'input file set differs from manifest')
    for rel, expected in entries.items():
        src, dst = source / rel, target / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        # Copy file bytes only; never propagate quarantine, signing metadata xattrs or source modes.
        shutil.copyfile(src, dst)
        require(digest(dst) == expected, 'input file digest mismatch: ' + rel)


def copy_payload(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')


def write_manifest(root, dest):
    results = [f'{digest(root / name)}  {name}' for name in tree(root)]
    dest.write_text('\n'.join(results) + '\n', encoding='utf-8')
    return digest(dest)


def config_file(path):
    data = json.loads(path.read_text(encoding='utf-8'))
    fields = {'name', 'bundle_id', 'version', 'build', 'macos_min', 'arch', 'sdk_build',
              'swift', 'clang', 'source_manifest_sha256', 'node_manifest_sha256'}
    require(isinstance(data, dict) and set(data) == fields and all(isinstance(v, str) and v for v in data.values()),
            'configuration must provide exactly the documented nonempty string fields')
    name = data['name']
    require(1 <= len(name) <= 80 and name == name.strip() and not name.startswith('.') and
            not any(c in '/:\\' or not c.isprintable() for c in name), 'invalid display name')
    require(re.fullmatch(r'[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}', data['bundle_id']) and
            len(data['bundle_id']) <= 155, 'invalid explicit bundle identifier')
    require(re.fullmatch(r'\d+\.\d+\.\d+', data['version']) and re.fullmatch(r'[1-9]\d{0,17}', data['build']),
            'version must be numeric X.Y.Z and build must be a positive numeric string')
    require(OS_VERSION.fullmatch(data['macos_min']), 'macos_min must be an explicit X.Y[.Z]')
    require(data['arch'] in {'arm64', 'x86_64'}, 'explicit single arch arm64 or x86_64 required')
    return data


def run(*args, env):
    return subprocess.check_output(args, env=env, text=True, stdin=subprocess.DEVNULL).strip()


def macho(path, cfg, env):
    arch = run('/usr/bin/lipo', '-archs', str(path), env=env)
    require(arch == cfg['arch'], f'{path.name}: unexpected architecture ({arch})')
    response = run('/usr/bin/vtool', '-show-build', str(path), env=env)
    minimums = re.findall(r'^\s*minos\s+(\S+)\s*$', response, flags=re.M)
    # Old binary deployment commands are intentionally not silently accepted.
    require(len(minimums) == 1 and re.search(r'^\s*platform\s+MACOS\s*$', response, flags=re.M),
            f'{path.name}: no single macOS LC_BUILD_VERSION')
    minimum = minimums[0]
    require(normalized_version(minimum) <= normalized_version(cfg['macos_min']),
            f'{path.name}: minos {minimum} is greater than declared {cfg["macos_min"]}')
    return {'arch': arch, 'minos': minimum}


def build(args):
    cfg = config_file(args.config)
    sources = manifest(args.source_manifest, cfg['source_manifest_sha256'])
    node_files = manifest(args.node_manifest, cfg['node_manifest_sha256'])
    require(set(node_files) == {'bin/node', 'LICENSE'}, 'Node manifest must pin bin/node and LICENSE; headers belong to source manifest')
    source = checked_root(args.source)
    node = checked_root(args.node)
    with tempfile.TemporaryDirectory(prefix='agent-radar-presign-input.', dir='/private/tmp') as tmp:
        work = Path(tmp)
        verified = work / 'sources'
        node_in = work / 'node'
        # Verify the copied snapshot, not a live checkout that a concurrent edit can change.
        copy_checked(source, verified, sources)
        require(all((node / rel).is_file() and (node / rel).resolve(strict=True) == node / rel for rel in node_files),
                'Node inputs must be real files')
        for rel, expected in node_files.items():
            copy_payload(node / rel, node_in / rel)
            require(digest(node_in / rel) == expected, 'Node input file digest mismatch: ' + rel)
        home = work / 'home'
        temp = work / 'tmp'
        home.mkdir()
        temp.mkdir()
        env = dict(DEFAULT_ENV, HOME=str(home), TMPDIR=str(temp))
        sdk_build = run('/usr/bin/xcrun', '--sdk', 'macosx', '--show-sdk-build-version', env=env)
        swift = run('/usr/bin/xcrun', '--sdk', 'macosx', 'swiftc', '--version', env=env).splitlines()[0]
        clang = run('/usr/bin/xcrun', '--sdk', 'macosx', 'clang', '--version', env=env).splitlines()[0]
        require((sdk_build, swift, clang) == (cfg['sdk_build'], cfg['swift'], cfg['clang']), 'macOS toolchain differs from explicit config')
        sdk = run('/usr/bin/xcrun', '--sdk', 'macosx', '--show-sdk-path', env=env)
        info = {'node': macho(node_in / 'bin/node', cfg, env)}
        target = f'{cfg["arch"]}-apple-macos{cfg["macos_min"]}'
        out = Path(tempfile.mkdtemp(prefix='agent-radar-presign.', dir='/private/tmp'))
        try:
            payload = out / 'payload'
            app = payload / (cfg['name'] + '.app')
            contents = app / 'Contents'
            res = contents / 'Resources'
            src = verified / 'app/src'
            assembly = verified / 'app/assembly'
            for name in ('node/bin/node', 'node/LICENSE'):
                copy_payload(node_in / name.removeprefix('node/'), res / name)
            copy_payload(verified / 'app/package.json', res / 'runtime/package.json')
            for base, destination in [(src, res / 'runtime/src'), (src / 'providers', res / 'runtime/src/providers')]:
                for f in sorted(base.glob('*.js')):
                    copy_payload(f, destination / f.name)
            copy_payload(assembly / 'assembly.js', res / 'runtime/src/assembly.js')
            copy_payload(assembly / 'entry.js', res / 'runtime/worker.js')
            for rel in tree(verified / 'core'):
                copy_payload(verified / 'core' / rel, res / 'radar-core' / rel)
            (contents / 'MacOS').mkdir()
            with (contents / 'Info.plist').open('wb') as f:
                plistlib.dump({'CFBundleIdentifier': cfg['bundle_id'], 'CFBundleName': cfg['name'],
                               'CFBundleDisplayName': cfg['name'], 'CFBundleExecutable': 'AgentRadar',
                               'CFBundlePackageType': 'APPL', 'CFBundleVersion': cfg['build'],
                               'CFBundleShortVersionString': cfg['version'], 'LSUIElement': True,
                               'LSMinimumSystemVersion': cfg['macos_min']}, f)
            native = contents / MACH['app']
            addon = contents / MACH['addon']
            run('/usr/bin/xcrun', '--sdk', 'macosx', 'clang', '-target', target, '-isysroot', sdk,
                '-std=c11', '-D_DARWIN_C_SOURCE', '-Wall', '-Wextra', '-Werror', '-fvisibility=hidden',
                '-bundle', '-undefined', 'dynamic_lookup', '-I', str(verified / 'node-headers'),
                str(assembly / 'writer-lock.c'), '-o', str(addon), env=env)
            run('/usr/bin/xcrun', '--sdk', 'macosx', 'swiftc', '-target', target, '-sdk', sdk,
                '-swift-version', '6', '-warnings-as-errors', '-O', '-framework', 'AppKit',
                str(verified / 'hud/StandaloneRadarPresentation.swift'), str(src / 'AppMain.swift'),
                '-o', str(native), env=env)
            for name, rel in MACH.items():
                path = contents / rel
                info[name] = macho(path, cfg, env)
                info[name]['path'] = 'Contents/' + rel
                dylibs = run('/usr/bin/otool', '-L', str(path), env=env).splitlines()[1:]
                deps = [line.strip().split(' (', 1)[0] for line in dylibs if line.strip()]
                require(all(dep.startswith(('/usr/lib/', '/System/Library/')) for dep in deps),
                        f'{path.name}: non-system dynamic library requires separate review')
                info[name]['dynamic_libraries'] = deps
                info[name]['sha256'] = digest(path)
            for rel in tree(app):
                path = app / rel
                with path.open('rb') as fd:
                    magic = fd.read(4).hex()
                if magic in {'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca', 'feedfacf', 'cffaedfe', 'feedface', 'cefaedfe'}:
                    require(rel in {'Contents/' + binary for binary in MACH.values()}, 'unreviewed Mach-O in payload: ' + rel)
                path.chmod(0o755 if rel in ('Contents/' + MACH['app'], 'Contents/' + MACH['node']) else 0o644)
            for base, dirs, _ in os.walk(app):
                for directory in dirs:
                    (Path(base) / directory).chmod(0o755)
            app.chmod(0o755)
            app_hash = write_manifest(app, out / 'app-sha256.txt')
            vendor_entitlements = subprocess.check_output(
                ['/usr/bin/codesign', '-d', '--entitlements', ':-', str(contents / MACH['node'])],
                env=env, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            vendor_keys = sorted(plistlib.loads(vendor_entitlements).keys()) if vendor_entitlements else []
            write_json(out / 'build-config.json', cfg)
            evidence = {'status': 'PRE-SIGN INPUT ONLY', 'config': cfg, 'mach_o': info, 'app_manifest_sha256': app_hash,
                        'node_existing_vendor_entitlement_keys': vendor_keys,
                        'node_signature_policy': 'Vendor signature is an input only; do not preserve vendor entitlements when separately authorized to sign.',
                        'recipe_sha256': digest(Path(__file__).resolve()),
                        'toolchain': {'sdk_build': sdk_build, 'swift': swift, 'clang': clang},
                        'relative_app': str(app.relative_to(out)), 'dmg': None,
                        'not_evaluated': ['Developer ID signing', 'Hardened Runtime', 'notarization', 'Gatekeeper', 'real device acceptance']}
            if args.dmg:
                dmg = out / 'UNSIGNED-LAYOUT-CHECK.dmg'
                run('/usr/bin/hdiutil', 'create', '-quiet', '-fs', 'HFS+', '-format', 'UDZO',
                    '-volname', 'UNSIGNED LAYOUT CHECK', '-srcfolder', str(payload), str(dmg), env=env)
                run('/usr/bin/hdiutil', 'verify', '-quiet', str(dmg), env=env)
                evidence['dmg'] = {'name': dmg.name, 'sha256': digest(dmg), 'verification': 'hdiutil verify (image checksum only)'}
            write_json(out / 'pre-sign-evidence.json', evidence)
        except BaseException:
            print(f'FAILED: partial output (do not sign): {out}', file=sys.stderr)
            raise
        print(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ('source', 'source-manifest', 'node', 'node-manifest', 'config'):
        parser.add_argument('--' + option, type=Path, required=True)
    parser.add_argument('--dmg', action='store_true', help='create and checksum-test an explicitly unsigned layout-only image')
    args = parser.parse_args()
    require(sys.platform == 'darwin', 'requires macOS')
    os.umask(0o077)
    build(args)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        sys.exit(f'Pre-sign preparation refused: {exc}')
