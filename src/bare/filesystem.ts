/** Node-local filesystem operations, transported as argv through the caller's executor. */
import type { Exec } from '../exec.js';
import { bareEnvironment, runBareCommand } from './command.js';

/** Reserved path for ownership of all mutations and guest admission for one pod. */
export function bareLockPath(root: string, name: string): string {
  return `${root === '/' ? '' : root}/.container-pods-${name}.lock`;
}

/**
 * Keep filesystem operations on the node, including lstat guards and rename(2)
 * publication. In particular, rename never interprets an existing destination
 * directory as a request to move the source inside it.
 */
const filesystem = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const [operation, root, name, ...operands] = process.argv.slice(1);
const pod = path.join(root, name);
const prefix = '.container-pods-' + name + '.';
const lock = path.join(root, prefix + 'lock');
const journal = path.join(root, prefix + 'stage');
const journalTemp = journal + '-temp';

// A missing entry and an unreadable or substituted entry are different outcomes.
function entry(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function directory(file) {
  if (!entry(file)?.isDirectory()) throw new Error('Expected a real directory: ' + file);
}

function absent(file) {
  if (entry(file)) throw new Error('Destination already exists: ' + file);
}

// Do not open foreign links, devices or pipes as state. O_NOFOLLOW also
// guards against a last-component symlink substitution at open time.
function readState(place) {
  directory(place);
  directory(path.join(place, 'workspace'));
  const file = path.join(place, 'state.json');
  const stat = entry(file);
  if (!stat?.isFile() || stat.nlink !== 1) throw new Error('Invalid bare state file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw new Error('Invalid bare state file');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Compare directory identities so aliases of the caller's paths are handled
// the same way, including on case-insensitive filesystems.
function contains(ancestor, descendant) {
  const target = fs.statSync(ancestor, { bigint: true });
  let current = fs.realpathSync.native(descendant);
  for (;;) {
    const here = fs.statSync(current, { bigint: true });
    if (here.dev === target.dev && here.ino === target.ino) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function erase(file) {
  const stat = entry(file);
  if (!stat) return;
  if (!stat.isDirectory()) {
    fs.unlinkSync(file);
    return;
  }
  // A copied mode may deny listing or unlinking children. Restore owner
  // access only on directories that are about to be deleted.
  if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(file, stat.mode | 0o700);
  for (const child of fs.readdirSync(file, { encoding: 'buffer' })) {
    eraseChild(file, child);
  }
  fs.rmdirSync(file);
}

// Retain byte-valued filenames when deleting data that is not UTF-8.
function eraseChild(parent, child) {
  erase(Buffer.concat([Buffer.from(parent), Buffer.from('/'), child]));
}

function archiveParent(archive) {
  const parent = path.dirname(archive);
  if (contains(root, parent) && !contains(parent, root)) {
    throw new Error('Archive destination is beneath a managed root entry');
  }
  if (path.basename(archive).toLowerCase().startsWith('.container-pods-')) {
    throw new Error('Archive destination uses a reserved name');
  }
  return fs.realpathSync.native(parent);
}

// The plan is returned before any stage exists. The journal gives the next
// lock holder the exact path, even when the archive parent is outside root.
function planStage(parent) {
  process.stdout.write(JSON.stringify(path.join(parent, prefix + randomUUID())));
}

function recordStage(stage) {
  // Publish the entire path before creating anything at that path.
  fs.writeFileSync(journalTemp, JSON.stringify(stage), { flag: 'wx', mode: 0o600 });
  fs.renameSync(journalTemp, journal);
}

function cleanStage() {
  if (entry(journalTemp)) fs.unlinkSync(journalTemp);
  if (!entry(journal)) return;
  const stage = JSON.parse(fs.readFileSync(journal, 'utf8'));
  erase(stage);
  fs.unlinkSync(journal);
}

// Inspect directory entries by raw name and do not follow symlinks.
function verifyArchiveEntries(file) {
  const stat = fs.lstatSync(file);
  if (stat.isFile() || stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) throw new Error('Unsupported archive entry: ' + file);
  for (const child of fs.readdirSync(file, { encoding: 'buffer' })) {
    verifyArchiveEntries(Buffer.concat([Buffer.from(file), Buffer.from('/'), child]));
  }
}

// Node's rename replaces existing empty directories. Call the OS primitive
// through the system Python's libc binding and propagate unsupported errors.
const noReplace = [
  'import ctypes, os, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'source, target = map(os.fsencode, sys.argv[1:])',
  'if sys.platform == "darwin":',
  '    result = libc.renamex_np(source, target, 4) # RENAME_EXCL',
  'else:',
  '    result = libc.renameat2(-100, source, -100, target, 1) # AT_FDCWD, RENAME_NOREPLACE',
  'if result != 0:',
  '    error = ctypes.get_errno()',
  '    raise OSError(error, os.strerror(error), os.fsdecode(target))',
].join('\n');

if (!fs.statSync(root).isDirectory()) throw new Error('Invalid bare root');
switch (operation) {
  case 'lock': {
    try {
      fs.writeFileSync(lock, operands[0], { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      process.stdout.write('busy');
    }
    break;
  }
  case 'unlock': {
    let holder;
    try {
      holder = fs.readFileSync(lock, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (holder === operands[0]) fs.unlinkSync(lock);
    break;
  }
  case 'clean-stage':
    cleanStage();
    break;
  case 'read':
    // A case-insensitive host can resolve an operand with a different spelling
    // to an existing pod. Only the name actually present in inventory is valid.
    if (entry(pod) && fs.readdirSync(root).includes(name)) {
      process.stdout.write(JSON.stringify(readState(pod)));
    }
    break;
  case 'list':
    process.stdout.write(JSON.stringify(
      fs.readdirSync(root, { withFileTypes: true }).filter((file) => file.isDirectory()).map((file) => file.name),
    ));
    break;
  case 'plan-pod': {
    absent(pod);
    const [image] = operands;
    if (image) {
      directory(image);
      if (contains(image, root)) throw new Error('Image contains the bare root');
    }
    planStage(root);
    break;
  }
  case 'stage-pod': {
    const [stage] = operands;
    absent(stage);
    recordStage(stage);
    fs.mkdirSync(stage, { mode: 0o700 });
    break;
  }
  case 'copy': {
    const [stage, image] = operands;
    fs.cpSync(image, path.join(stage, 'workspace'), {
      recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false,
    });
    break;
  }
  case 'read-stage': {
    const [stage] = operands;
    const files = fs.readdirSync(stage).sort();
    if (files.length !== 2 || files[0] !== 'state.json' || files[1] !== 'workspace') {
      throw new Error('Invalid bare archive layout');
    }
    verifyArchiveEntries(path.join(stage, 'workspace'));
    process.stdout.write(readState(stage));
    break;
  }
  case 'write': {
    const [place] = operands;
    directory(place);
    const temp = path.join(place, '.state-' + randomUUID());
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, fs.readFileSync(0));
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, path.join(place, 'state.json'));
    } finally {
      if (entry(temp)) fs.unlinkSync(temp);
    }
    break;
  }
  case 'publish-pod': {
    const result = spawnSync('/usr/bin/python3', ['-ISB', '-c', noReplace, operands[0], pod], {
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Exclusive pod publication failed');
    break;
  }
  case 'plan-archive':
    verifyArchiveEntries(path.join(pod, 'workspace'));
    planStage(archiveParent(operands[0]));
    break;
  case 'stage-archive': {
    const [stage] = operands;
    absent(stage);
    recordStage(stage);
    fs.closeSync(fs.openSync(stage, 'wx', 0o600));
    break;
  }
  case 'publish-archive': {
    const [stage, archive] = operands;
    const parent = archiveParent(archive);
    fs.renameSync(stage, path.join(parent, path.basename(archive)));
    break;
  }
  case 'remove':
    erase(operands[0]);
    break;
  default:
    throw new Error('Unknown bare filesystem operation');
}
`;

/** Bind the filesystem protocol to the caller's executor and chosen root. */
export function bareFilesystem(exec: Exec, node: string, root: string) {
  return async (
    operation: string,
    name: string,
    operands: readonly string[] = [],
    stdin?: string,
  ): Promise<string> => {
    const result = await runBareCommand(exec, {
      command: node,
      args: ['-e', filesystem, '--', operation, root, name, ...operands],
      env: bareEnvironment,
      stdin,
    });
    return result.stdout;
  };
}
