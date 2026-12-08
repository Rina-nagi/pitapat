import argparse
import json
import os
import pathlib
import plistlib
import pwd
import re
import subprocess


SYSTEM_KEYS = {'AppleTextDirection', 'NSForceRightToLeftWritingDirection',
               'NSTreatUnknownArgumentsAsOpen', 'SKPurchaseIntentUpdatesLastChecked'}


def preference_keys(domain, destination):
    subprocess.run(['/usr/bin/defaults', 'export', domain, str(destination)],
                   check=True, capture_output=True, timeout=30)
    return sorted(plistlib.loads(destination.read_bytes()).keys())


def app_preference_path(home, domain):
    if not re.fullmatch(r'[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)+', domain):
        raise ValueError('Expected an App preference domain, not a file path.')
    return home / 'Library/Preferences' / (domain + '.plist')


def key_changes(before, after):
    added = sorted(set(after) - set(before))
    removed = sorted(set(before) - set(after))
    return added, removed, sorted(set(added) - SYSTEM_KEYS)


def clean_preferences(destination, domain, before_file):
    home = pathlib.Path(pwd.getpwuid(os.getuid()).pw_dir)
    if pathlib.Path.home() != home:
        raise RuntimeError('Preference cleanup must run with the real HOME.')
    before = json.loads(before_file.read_text())
    if before['home'] != str(home) or before['app_domain'] != domain:
        raise RuntimeError('Preference cleanup needs this App domain and the same real HOME snapshot.')
    pref = app_preference_path(home, domain)
    existed = str(pref) in before['entries']
    if existed and not pref.exists():
        raise RuntimeError('The pre-existing App preference file disappeared; do not clean it.')
    destination.mkdir(mode=0o700)
    result = {'domain': domain, 'before': str(before_file), 'existed_before': existed,
              'present_after': pref.exists(), 'keys': [], 'removed': False}
    if pref.exists():
        result['keys'] = preference_keys(domain, destination / 'after.plist')
        added, removed, unexpected = key_changes(before['application_keys'], result['keys'])
        result['added_keys'] = added
        (destination / 'keys.json').write_text(json.dumps(result['keys']) + '\n')
        print('APP_PREFERENCE_KEYS=' + json.dumps(result['keys']))
        if unexpected or removed:
            raise SystemExit('STOP: App preference keys changed: ' + json.dumps({'unexpected': unexpected, 'removed': removed}))
        if not existed:
            subprocess.run(['/usr/bin/defaults', 'delete', domain],
                           check=True, capture_output=True, timeout=30)
            pref.unlink(missing_ok=True)
            check = subprocess.run(['/usr/bin/defaults', 'read', domain],
                                   capture_output=True, text=True, timeout=30)
            missing = 'does not exist' in (check.stdout + check.stderr).lower()
            if pref.exists() or not missing:
                raise RuntimeError('App preference domain still exists or its absence could not be verified.')
            result['removed'] = True
    (destination / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
    print('APP_PREFERENCES_CLEAN=' + json.dumps(result))


def snapshot(destination, internal_name, domain):
    home = pathlib.Path(pwd.getpwuid(os.getuid()).pw_dir)
    if pathlib.Path.home() != home:
        raise RuntimeError('Home metadata must be measured with the real HOME.')
    if destination.exists():
        raise FileExistsError(destination)
    workshop = home / 'mousecrew'
    daily = home / 'Library/Application Support' / internal_name
    entries = {}

    def record(entry):
        try:
            stat = entry.lstat()
        except FileNotFoundError:
            return
        entries[str(entry)] = {'mtime_ns': stat.st_mtime_ns, 'mode': stat.st_mode}

    for root in [home, home / 'Library/Caches', home / 'Library/Application Support',
                 home / 'Library/Preferences', workshop, daily]:
        if not root.exists():
            entries[str(root)] = None
            continue
        for entry in sorted(root.iterdir()):
            record(entry)
        if root in [workshop, daily]:
            def fail(error):
                if not isinstance(error, FileNotFoundError):
                    raise error
            for directory, dirs, files in os.walk(root, onerror=fail, followlinks=False):
                for name in sorted(dirs + files):
                    entry = pathlib.Path(directory) / name
                    record(entry)
    pref = home / 'Library/Preferences/com.github.Electron.plist'
    keys = []
    if pref.exists():
        exported = destination.with_suffix('.electron.plist')
        keys = preference_keys('com.github.Electron', exported)
    app_keys = []
    if app_preference_path(home, domain).exists():
        app_keys = preference_keys(domain, destination.with_suffix('.application.plist'))
    result = {'home': str(home), 'entries': entries, 'electron_keys': keys,
              'app_domain': domain, 'application_keys': app_keys}
    destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print('HOME_METADATA_ENTRIES=' + str(len(entries)))


def compare(before_file, after_file, destination, markers):
    if destination.exists():
        raise FileExistsError(destination)
    before = json.loads(before_file.read_text())
    after = json.loads(after_file.read_text())
    if before['home'] != after['home'] or before['app_domain'] != after['app_domain'] or before['app_domain'] != markers[2]:
        raise RuntimeError('Home metadata snapshots refer to different homes or App domains.')
    old = before['entries']
    new = after['entries']
    changes = [{'path': key, 'before': old.get(key), 'after': new.get(key)}
               for key in sorted(old.keys() | new.keys()) if old.get(key) != new.get(key)]
    daily = str(pathlib.Path(before['home']) / 'Library/Application Support' / markers[0])

    def in_daily(key):
        return key == daily or key.startswith(daily + '/')

    projects = str(pathlib.Path(before['home']) / 'mousecrew' / 'projects')

    # 项目树在出包期间仍可能被用户或小机写入，所以只记不停；
    # 只认「projects」这一节本身和它下面，`projects-x` 这种名字照旧停。
    def in_projects(key):
        return key == projects or key.startswith(projects + '/')

    git_dir = str(pathlib.Path(before['home']) / 'mousecrew' / '.git')

    # 仓库提交簿在出包期间仍可能被写入；只认「.git」这一节本身
    # 和它下面（跟 projects 一样只记不停），`git-x`、`.git-x` 这种名字照旧停。
    def in_git_dir(key):
        return key == git_dir or key.startswith(git_dir + '/')

    daily_changes = [row for row in changes if in_daily(row['path'])]
    projects_changes = [row for row in changes if in_projects(row['path'])]
    git_data_changes = [row for row in changes if in_git_dir(row['path'])]
    # Sogou can independently remove/recreate this exact directory during notary wait.
    sogouinput = str(pathlib.Path(before['home']) / '.sogouinput')
    sogouinput_changes = [row for row in changes if row['path'] == sogouinput]
    gated_changes = [row for row in changes
                     if not in_daily(row['path']) and not in_projects(row['path']) and not in_git_dir(row['path'])
                     and row['path'] != sogouinput]
    added = sorted(key for key in new.keys() - old.keys()
                   if not in_daily(key) and not in_projects(key) and not in_git_dir(key) and key != sogouinput)
    removed = sorted(key for key in old.keys() - new.keys()
                     if not in_daily(key) and not in_projects(key) and not in_git_dir(key) and key != sogouinput)
    workshop = str(pathlib.Path(before['home']) / 'mousecrew')
    workshop_changes = [row for row in changes
                        if (row['path'] == workshop or row['path'].startswith(workshop + '/'))
                        and not in_projects(row['path']) and not in_git_dir(row['path'])]
    pref = str(pathlib.Path(before['home']) / 'Library/Preferences/com.github.Electron.plist')
    app_pref = str(app_preference_path(pathlib.Path(before['home']), markers[2]))
    markers = [value.lower() for value in ['electron', 'npm', 'node-gyp'] + markers]

    def touching(file):
        # 只看家目录下面那段：家目录自己的路径里碰巧带 npm 这类字，不能让家里每个文件都算沾边。
        path = pathlib.PurePath(file)
        try:
            path = path.relative_to(before['home'])
        except ValueError:
            pass
        lowered = str(path).lower()
        # `.cache` 只认路径里整整一节叫它；苹果那个 CloudSubscriptionFeatures.cache.plist 名字里夹着的不算。
        return any(marker in lowered for marker in markers) or '.cache' in path.parts

    related = [row for row in gated_changes if row['path'] not in [pref, app_pref]
               and touching(row['path'])]
    pref_added, pref_removed, unexpected = key_changes(before['electron_keys'], after['electron_keys'])
    app_added, app_removed, app_unexpected = key_changes(before['application_keys'], after['application_keys'])
    result = {'added': added, 'removed': removed, 'workshop': workshop_changes,
              'related': related, 'electron_keys_added': pref_added,
              'electron_keys_removed': pref_removed, 'unexpected_keys': unexpected,
              'application_keys_added': app_added, 'application_keys_removed': app_removed,
              'unexpected_application_keys': app_unexpected,
              'daily_data_changes': daily_changes, 'projects_data_changes': projects_changes,
              'git_data_changes': git_data_changes,
              'sogouinput_changes': sogouinput_changes,
              'all_metadata_changes': changes}
    destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(f'HOME_GUARD added={len(added)} removed={len(removed)} '
          f'workshop={len(workshop_changes)} related={len(related)} '
          f'unexpected_keys={len(unexpected) + len(app_unexpected)} removed_keys={len(pref_removed) + len(app_removed)}')
    print('ELECTRON_KEYS_ADDED=' + json.dumps(pref_added))
    print('APPLICATION_KEYS_ADDED=' + json.dumps(app_added))
    print('SOGOUINPUT_CHANGES=' + json.dumps(sogouinput_changes))
    print(f'DAILY_DATA_CHANGES={len(daily_changes)} names_retained_in={destination}')
    print(f'PROJECTS_DATA_CHANGES={len(projects_changes)} names_retained_in={destination}')
    print(f'GIT_DATA_CHANGES={len(git_data_changes)} names_retained_in={destination}')
    if added or removed or workshop_changes or related or unexpected or pref_removed or app_unexpected or app_removed:
        raise SystemExit('STOP: real-home metadata changed; retain evidence for dispatcher review.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='command', required=True)
    take = commands.add_parser('snapshot')
    take.add_argument('destination', type=pathlib.Path)
    take.add_argument('internal_name')
    take.add_argument('domain')
    diff = commands.add_parser('compare')
    diff.add_argument('before', type=pathlib.Path)
    diff.add_argument('after', type=pathlib.Path)
    diff.add_argument('destination', type=pathlib.Path)
    diff.add_argument('markers', nargs=3)
    clean = commands.add_parser('clean-preferences')
    clean.add_argument('destination', type=pathlib.Path)
    clean.add_argument('domain')
    clean.add_argument('before', type=pathlib.Path)
    args = parser.parse_args()
    if args.command == 'snapshot':
        snapshot(args.destination, args.internal_name, args.domain)
    elif args.command == 'compare':
        compare(args.before, args.after, args.destination, args.markers)
    else:
        clean_preferences(args.destination, args.domain, args.before)
