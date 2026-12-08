import hashlib
import os
import subprocess
import tempfile
import time

from lib.contractlib import ToolError

GIT_ENV = ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
           'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES')

LOCK_DIR_NAME = 'mousecrew-test-run-locks'
SLOT_COUNT = 2
SLOT_DIR = '/tmp/mousecrew-test-run-slots'
SLOT_DIR_ENV = 'MOUSECREW_TEST_RUN_SLOT_DIR'
SLOT_LOCK_NAME = 'slot-%d.lock'
FAST_LOCK_NAME = 'fast-slot.lock'
SLOT_LOCK_NAMES = tuple(SLOT_LOCK_NAME % index for index in range(1, SLOT_COUNT + 1)) + (FAST_LOCK_NAME,)

MUTATE_TAG_ENV = 'MOUSECREW_MUTATE_TAG'
MUTATE_CLOCK_ENV = 'MOUSECREW_MUTATE_CLOCK'
CLOCK_QUEUED = 'queued'
CLOCK_RUNNING = 'running'


def marks_directory():
    directory = os.path.expanduser('~/.cache/mousecrew-mutate')
    if os.name == 'nt':
        directory = os.path.normpath(directory)
    return directory


def clean_env(env=None):
    base = dict(os.environ if env is None else env)
    for name in GIT_ENV:
        base.pop(name, None)
    return base


def _normal(path):
    path = os.path.normpath(os.path.realpath(path))
    if os.name == 'nt':
        path = os.path.normcase(path)
    return path


def same_path(a, b):
    return _normal(a) == _normal(b)


def tree_top(cwd):
    run = subprocess.run(['git', '-C', cwd, 'rev-parse', '--show-toplevel'],
                         capture_output=True, text=True, errors='replace', env=clean_env())
    if run.returncode != 0:
        return None
    top = run.stdout.strip()
    if not top:
        return None
    return _normal(top)


def in_tree(path, top):
    path = _normal(path)
    if path == top or path.startswith(top + os.sep):
        return True
    if os.name == 'nt' and path.startswith(top + '/'):
        return True
    return False


def occupies_tree(line, top):
    parts = line.strip().split(None, 1)
    if len(parts) != 2:
        return False
    texts = [_normal(parts[1])]
    real = _normal(os.path.realpath(parts[1]))
    if real not in texts:
        texts.append(real)
    for text in texts:
        if text == top or text.startswith(top + os.sep) or text.startswith(top + ' '):
            return True
    return False


def mark_key(path):
    return hashlib.sha1(path.encode()).hexdigest()[:16]


def mark_paths(path):
    key = mark_key(path)
    directory = marks_directory()
    return (os.path.join(directory, key + '.orig'), os.path.join(directory, key + '.path'))


def list_marks():
    try:
        names = os.listdir(marks_directory())
    except FileNotFoundError:
        return []
    found = []
    for name in sorted(names):
        if not name.endswith('.path'):
            continue
        key = name[:-len('.path')]
        tag = os.path.join(marks_directory(), name)
        orig = os.path.join(marks_directory(), key + '.orig')
        try:
            with open(tag, 'r', encoding='utf-8', errors='replace') as handle:
                target = handle.read().strip() or None
        except OSError:
            target = None
        found.append((key, tag, orig, target))
    return found


def write_clock(path, queued):
    with open(path, 'w', encoding='utf-8') as handle:
        handle.write(CLOCK_QUEUED if queued else CLOCK_RUNNING)


def clock_queued(path):
    try:
        with open(path, encoding='utf-8') as handle:
            return handle.read() == CLOCK_QUEUED
    except (OSError, UnicodeDecodeError):
        return False


def windows_user_directory(name):
    profile = os.environ.get('USERPROFILE')
    if not profile or not os.path.isabs(profile):
        raise ToolError('USERPROFILE 不是绝对路径，无法确定排队目录')
    return os.path.join(profile, '.cache', name)


def lock_dir(create=True):
    directory = (windows_user_directory(LOCK_DIR_NAME)
                 if os.name == 'nt' else os.path.join(tempfile.gettempdir(), LOCK_DIR_NAME))
    if create:
        os.makedirs(directory, exist_ok=True)
    return directory


def slot_directory(create=True):
    directory = (os.environ.get(SLOT_DIR_ENV)
                 or (windows_user_directory('mousecrew-test-run-slots') if os.name == 'nt' else SLOT_DIR))
    if create:
        try:
            os.makedirs(directory, exist_ok=True)
        except OSError as error:
            raise ToolError('test-run：名额目录 %s 建不出来：%s' % (directory, error))
    return directory


def occupant_line(lines):
    for line in reversed(lines):
        if line.strip():
            return line.strip()
    return None


def occupant(handle):
    try:
        handle.seek(0)
        lines = handle.read().splitlines()
    except OSError:
        return '另一份还在跑'
    return occupant_line(lines) or '另一份还在跑'


def remember(handle, cwd, extra=''):
    handle.seek(0)
    handle.truncate()
    handle.write(('%s %s %s' % (time.strftime('%H:%M:%S'), cwd, extra)).strip())
    handle.flush()


def held(path, fcntl):
    try:
        handle = open(path, 'a+', encoding='utf-8')
    except OSError:
        return False
    try:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        except OSError:
            return False
    finally:
        handle.close()
    return False


class WindowsLocks:
    LOCK_EX = 1
    LOCK_NB = 2

    @staticmethod
    def flock(fd, mode):
        import msvcrt
        while True:
            os.lseek(fd, 0, os.SEEK_SET)
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return
            except OSError as error:
                if error.errno not in (13, 36):
                    raise
                if mode & WindowsLocks.LOCK_NB:
                    raise BlockingIOError(error.errno, str(error)) from error
                time.sleep(0.1)


def locks_for_platform():
    if os.name == 'nt':
        return WindowsLocks
    try:
        import fcntl
    except ImportError:
        return None
    return fcntl
