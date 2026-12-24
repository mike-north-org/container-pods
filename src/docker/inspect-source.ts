/** Descriptor-relative node observations. */
import { engineSource } from './engine-source.js';

/** Fixed observation program for trusted interpreter dispatch. @internal */
export const inspectSource =
  engineSource +
  String.raw`
def walk(path, controller=False):
    # Pin each ancestor before examining its child. Never resolve aliases.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os,'O_PATH',os.O_RDONLY)
    fd = os.open('/',flags)
    try:
        parts = path[1:].split('/')
        for part in parts[:-1]:
            if stat.S_ISLNK(os.stat(part,dir_fd=fd,follow_symlinks=False).st_mode):
                return None
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        if controller:
            return os.open(parts[-1],os.O_NOFOLLOW|os.O_NONBLOCK|os.O_RDONLY,dir_fd=fd)
        return os.stat(parts[-1],dir_fd=fd,follow_symlinks=False)
    finally:
        os.close(fd)

def directory(path):
    try:
        entry = walk(path)
        if entry is None or stat.S_ISLNK(entry.st_mode):
            return dict(kind='symlink')
        if not stat.S_ISDIR(entry.st_mode):
            return dict(kind='other')
        return dict(kind='directory',owned=entry.st_uid==os.geteuid(),mode=stat.S_IMODE(entry.st_mode))
    except FileNotFoundError:
        return dict(kind='missing')
    except OSError:
        return dict(kind='unknown')

def controllers():
    # Linux fstatfs starts with a native word containing the filesystem magic.
    if sys.platform=='linux':
        try:
            import ctypes
            fd = walk('/sys/fs/cgroup/cgroup.controllers',True)
            if fd is None:
                return None
            try:
                buf = (ctypes.c_long*64)()
                if ctypes.CDLL(None).fstatfs(fd,buf)!=0 or buf[0]!=0x63677270:
                    return None
                data = os.read(fd,4097)
                if len(data)<=4096 and re.fullmatch(rb'[a-zA-Z0-9_ \n]*',data):
                    return data.decode('ascii').split()
            finally:
                os.close(fd)
        except (ImportError,AttributeError,OSError):
            pass
    return None

host = os.uname()
reply(dict(python=python,host=host.sysname,architecture=host.machine,
           controllers=controllers(),state=directory(request['stateDirectory']),engine=inspect_engine()))
`;
