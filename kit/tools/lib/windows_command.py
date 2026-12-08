import os

from lib.contractlib import ToolError


UNSAFE_BATCH_CHARS = '&|<>^%!"()\r\n'
UNSAFE_BATCH_PATH_CHARS = '&|<>^%!"\r\n'
EXECUTABLE_EXTENSIONS = {'.exe', '.com', '.cmd', '.bat'}


def unsafe_batch_path(path):
    quoted = ' ' in path or '\t' in path
    for char in path:
        if char in UNSAFE_BATCH_PATH_CHARS or (char in '()' and not quoted):
            return char
    return None


def unsafe_batch_argument(arguments):
    for index, value in enumerate(arguments):
        for char in value:
            if char in UNSAFE_BATCH_CHARS:
                return index, char
    return None


def prepare_windows_command(command, env):
    name = command[0]
    extension = os.path.splitext(name)[1].lower()
    extensions = [extension] if extension else [
        item.lower() for item in env.get('PATHEXT', '.COM;.EXE;.BAT;.CMD').split(';')
        if item.lower() in EXECUTABLE_EXTENSIONS
    ]
    if extension and extension not in EXECUTABLE_EXTENSIONS:
        raise ToolError('Windows 不支持直接运行此命令类型；请直接运行它背后的程序')
    directories = [''] if os.path.dirname(name) else ['', *env.get('PATH', '').split(os.pathsep)]
    resolved = None
    for directory in directories:
        for suffix in extensions:
            candidate = os.path.join(directory.strip('"'), name + ('' if extension else suffix))
            if os.path.isfile(candidate):
                resolved = os.path.abspath(candidate)
                break
        if resolved is not None:
            break
    if resolved is None:
        return command
    if os.path.splitext(resolved)[1].lower() in ('.cmd', '.bat'):
        char = unsafe_batch_path(resolved)
        if char is not None:
            raise ToolError('Windows 批处理的命令路径含字符 %r，cmd 会重新解析，不能原样传递；请直接运行背后的程序，例如 node 加脚本' % char)
        issue = unsafe_batch_argument(command[1:])
        if issue is not None:
            index, char = issue
            raise ToolError('Windows 批处理的第 %d 个参数含字符 %r，cmd 会重新解析，不能原样传递；请直接运行背后的程序，例如 node 加脚本' % (index + 1, char))
    return [resolved, *command[1:]]
